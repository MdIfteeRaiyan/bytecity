// Quote-aware tokenizer for rule English (Rule Language §1.7). Syntax view only: values inside quotes are
// kept byte-for-byte; word tokens carry a lower-cased, apostrophe-normalised `w` used for matching syntax.

export class ParseError extends Error {
  constructor(code, message = code, kind = "syntax") {
    super(message);
    this.code = code;
    this.kind = kind; // "syntax" = text does not follow the conventions; "unresolved" = subject has no keyword
  }
}

const WORD = /[\p{L}\p{M}][\p{L}\p{M}\p{N}'’_-]*/uy;
const INT = /-?\d+/y;
const SPACE = /\s/u;
const CLOSER = { '"': '"', "“": "”" }; // straight and curly double quotes

// Reads a quoted value starting at text[i]. `\"` and `\\` are escapes; every other character is kept as is.
export function readQuote(text, i) {
  const closer = CLOSER[text[i]];
  let value = "";
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (c === "\\" && (text[j + 1] === '"' || text[j + 1] === "\\" || text[j + 1] === closer)) {
      value += text[j + 1];
      j++;
    } else if (c === closer) {
      return { value, end: j + 1 };
    } else {
      value += c;
    }
  }
  throw new ParseError("UNTERMINATED_QUOTE", `quote opened at ${i} is never closed`);
}

function readParen(text, i) {
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c in CLOSER) j = readQuote(text, j).end - 1;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j + 1;
  }
  throw new ParseError("UNTERMINATED_PAREN", `parenthesis opened at ${i} is never closed`);
}

// Token kinds: Q quoted value, P parenthetical (opaque), N integer, W word, S punctuation/symbol.
export function tokenize(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (SPACE.test(c)) { i++; continue; }
    if (c in CLOSER) {
      const { value, end } = readQuote(text, i);
      out.push({ t: "Q", value, raw: text.slice(i, end), start: i, end });
      i = end;
    } else if (c === "(") {
      const end = readParen(text, i);
      out.push({ t: "P", raw: text.slice(i, end), start: i, end });
      i = end;
    } else if (/\d/.test(c) || (c === "-" && /\d/.test(text[i + 1] ?? "") && !/[\p{L}\p{N}]/u.test(text[i - 1] ?? " "))) {
      INT.lastIndex = i;
      const lexeme = INT.exec(text)[0];
      const end = i + lexeme.length;
      if (/[\p{L}\p{M}]/u.test(text[end] ?? "")) throw new ParseError("ABBREVIATED_NUMBER", `number "${lexeme}" is glued to letters`);
      if (/[.,]\d/.test(text.slice(end, end + 2))) throw new ParseError("NUMBER_FORMAT", `number "${lexeme}" has a separator or fraction`);
      out.push({ t: "N", lexeme, value: BigInt(lexeme), raw: lexeme, start: i, end });
      i = end;
    } else {
      WORD.lastIndex = i;
      const m = WORD.exec(text);
      if (m) {
        out.push({ t: "W", raw: m[0], w: m[0].toLowerCase().replaceAll("’", "'"), start: i, end: i + m[0].length });
        i += m[0].length;
      } else {
        out.push({ t: "S", s: c, raw: c, start: i, end: i + 1 });
        i++;
      }
    }
  }
  return out;
}
