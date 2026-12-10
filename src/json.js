// Lossless JSON integers. Every integer token parses to BigInt, using the original
// source text (JSON.parse reviver context, Node >= 21), so >2^53 never rounds.
// Tokens with a fraction or exponent ("1.5", "1e3", "10.0") stay Number: never an integer.
// Booleans stay booleans, so booleans are never numbers.
const INT_TOKEN = /^-?\d+$/;

// A valid JSON number token that overflows a double (e.g. 1e400). It is valid JSON, so it is not
// MALFORMED_JSON; it is just never an integer. The source token is kept so it cannot round to
// Infinity or collapse with another overflowing token.
export class NonFinite {
  constructor(source) {
    this.source = source;
    Object.freeze(this);
  }
}

export function parseJson(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value !== "number") return value;
    if (!Number.isFinite(value)) return new NonFinite(context.source);
    return INT_TOKEN.test(context.source) ? BigInt(context.source) : value;
  });
}

// BigInt / NonFinite -> bare numeric token on the wire.
export function stringifyJson(value) {
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === "bigint") return JSON.rawJSON(v.toString());
    return v instanceof NonFinite ? JSON.rawJSON(v.source) : v;
  });
}
