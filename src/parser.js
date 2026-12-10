// Syntax stage of the English rule compiler (Rule Language §1.7). Turns one rule text into
// { when, then: {decision, reason, freeze}, stop } using an INJECTED subject resolver. No keyword
// knowledge lives here; Slice 06 supplies the real resolver.
//
// SUBJECT RESOLVER CONTRACT
//   resolver.resolve(request) -> Resolution | null
//   request (compare leaf): {
//     kind: "compare",
//     clause:     string   original leaf text, untouched (quotes, case, spacing, apostrophes)
//     subject:    string   clause with the comparator+literal span replaced by "⟨_⟩" (numbers in windows stay)
//     matched:    string   source text of the comparator+literal span
//     span:       [start, end]  offsets of `matched` inside `clause`
//     comparator: "eq"|"neq"|"gt"|"gte"|"lt"|"lte"|"in"|"not_in"|"contains_any"|"is_missing"
//     literal:    { type: "integer"|"string"|"boolean"|"null", value, raw } | { type: "list", items: [literal], value: [...] } | null (is_missing)
//   }
//   request (bare leaf, no comparator found, e.g. "a transfer to a payee they have never paid before"):
//     { kind: "bare", clause }
//   Resolution: { fact }                      compare leaf; parser keeps comparator and literal
//             | { fact, op, value }           override (enum words, bare predicates); op/value replace the parsed ones
//             | { unknown: true }             phrase names something the keyword table lacks -> UNKNOWN_FACT (always missing)
//   null / undefined -> ParseError UNRESOLVED_SUBJECT (kind "unresolved").
//
// NESTING: levels = group objects (all/any/not) on the deepest path; leaves do not count. Max 5 (RL §1.1).
import { tokenize, ParseError } from "./lexer.js";

export { ParseError };
export const UNKNOWN_FACT = "unknown.keyword";
export const MAX_NESTING = 5;
export const PLACEHOLDER = "⟨_⟩";

const OPS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any", "is_missing"]);
const REASONS = [
  ["account takeover", "ACCOUNT_TAKEOVER"], ["mule activity", "MULE_ACTIVITY"], ["social engineering scam", "SOCIAL_ENGINEERING_SCAM"],
  ["card testing", "CARD_TESTING"], ["dormant reactivation", "DORMANT_REACTIVATION"],
].map(([p, c]) => [p.split(" "), c]);
const UNITS = new Set(["taka", "minute", "minutes", "ago", "time", "times", "day", "days", "hour", "hours", "percent", "year", "years", "old"]);
const NUMBER_WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const LEAD_TRIM = new Set(["if", "when", "then", "and"]);
const TRAIL_TRIM = new Set(["then", "and", "so"]);
const FILLER = new Set(["it", "that", "this", "they", "matches", "match", "is", "the", "case", "happens", "does", "so", "all", "true", "of", "then", "if", "when", "and"]);
const VAGUE = new Set(["over", "under", "above", "below", "between", "around", "about"]);

const isW = (t, w) => t?.t === "W" && t.w === w;
const isS = (t, s) => t?.t === "S" && t.s === s;
const wordsAt = (toks, i, words) => words.every((w, k) => isW(toks[i + k], w));

// ---- literals ----
function literalOf(tok, next, raw) {
  const type = tok.t === "Q" ? "string" : tok.t === "N" ? "integer" : tok.w === "null" ? "null" : "boolean";
  const value = tok.t === "Q" ? tok.value : tok.t === "N" ? tok.value : tok.w === "null" ? null : tok.w === "true";
  return { type, value, raw: raw ?? tok.raw, next };
}
function readLiteral(toks, i) {
  const t = toks[i];
  if (!t) return null;
  if (isW(t, "the") && isW(toks[i + 1], "number") && toks[i + 2]?.t === "N") return { ...literalOf(toks[i + 2], i + 3), raw: toks[i + 2].raw };
  if (isW(t, "the") && isW(toks[i + 1], "string") && toks[i + 2]?.t === "Q") return { ...literalOf(toks[i + 2], i + 3), raw: toks[i + 2].raw };
  if (isW(t, "the") && isW(toks[i + 1], "boolean") && (isW(toks[i + 2], "true") || isW(toks[i + 2], "false"))) return literalOf(toks[i + 2], i + 3);
  if (t.t === "Q" || t.t === "N") return literalOf(t, i + 1);
  if (isW(t, "true") || isW(t, "false") || isW(t, "null")) return literalOf(t, i + 1);
  return null;
}
function readClaim(toks, i) { // ", which is never|always true"
  if (isS(toks[i], ",") && wordsAt(toks, i + 1, ["which", "is"]) && (isW(toks[i + 3], "never") || isW(toks[i + 3], "always")) && isW(toks[i + 4], "true")) {
    return { claim: toks[i + 3].w, next: i + 5 };
  }
  return { claim: null, next: i };
}
function readList(toks, i, op) {
  let k = i;
  if (isS(toks[k], ":")) k++;
  if (wordsAt(toks, k, ["an", "empty", "list"])) {
    k += 3;
    if (isW(toks[k], "of")) k++;
    if (isW(toks[k], "values") || isW(toks[k], "strings")) k++;
    const { claim, next } = readClaim(toks, k);
    const want = op === "not_in" ? "always" : "never";
    if (claim && claim !== want) throw new ParseError("EMPTY_LIST_CLAIM", `an empty ${op} list is ${want} true, text says ${claim}`);
    return { items: [], next };
  }
  const first = readLiteral(toks, k);
  if (!first) throw new ParseError("LIST_EXPECTED", "expected a list of values");
  const items = [first];
  k = first.next;
  for (;;) {
    let m = k;
    if (isS(toks[m], ",")) m++;
    if (isW(toks[m], "and") || isW(toks[m], "or")) m++;
    else if (m === k) break;
    const item = readLiteral(toks, m);
    if (!item) break;
    items.push(item);
    k = item.next;
  }
  return { items, next: k };
}
function listHeadAt(toks, i) { // returns { op, valueAt } where valueAt is where the list starts
  let k = i;
  if (isW(toks[k], "contains") && wordsAt(toks, k + 1, ["any", "of"])) {
    k += 3;
    if (isW(toks[k], "these")) k++;
    else if (wordsAt(toks, k, ["the", "following"])) k += 2;
    if (isS(toks[k], ",")) k++;
    if (!wordsAt(toks, k, ["ignoring", "case"])) return null;
    return { op: "contains_any", valueAt: k + 2 };
  }
  if (!isW(toks[k], "is")) return null;
  k++;
  const op = wordsAt(toks, k, ["one", "of"]) ? "in" : wordsAt(toks, k, ["none", "of"]) ? "not_in" : null;
  if (!op) return null;
  k += 2;
  if (isW(toks[k], "these")) k++;
  else if (wordsAt(toks, k, ["the", "following"])) k += 2;
  return { op, valueAt: k };
}
function numOrMoreAt(toks, i) { // "60 minutes ago or less", "1 or more"
  if (toks[i]?.t !== "N") return null;
  let j = i + 1;
  while (j < i + 4 && toks[j]?.t === "W" && UNITS.has(toks[j].w)) j++;
  if (isW(toks[j], "or") && (isW(toks[j + 1], "more") || isW(toks[j + 1], "less"))) {
    return { op: isW(toks[j + 1], "more") ? "gte" : "lte", next: j + 2 };
  }
  return null;
}

// ---- leaves ----
function leafEnd(toks, i) {
  let k = i;
  while (k < toks.length) {
    const head = listHeadAt(toks, k);
    if (head) { k = readList(toks, head.valueAt, head.op).next; continue; }
    if (wordsAt(toks, k, ["is", "missing", "or", "null"])) { k += 4; continue; }
    const nm = numOrMoreAt(toks, k);
    if (nm) { k = nm.next; continue; }
    const t = toks[k];
    if ((t.t === "S" && [",", ";", ":"].includes(t.s)) || isW(t, "and") || isW(t, "or")) break;
    k++;
  }
  return k;
}
function candidates(toks, i, end) {
  const out = [];
  const add = (prio, op, start, stop, literal) => out.push({ prio, op, start, end: stop, literal });
  for (let k = i; k < end; k++) {
    const head = listHeadAt(toks, k);
    if (head) {
      const list = readList(toks, head.valueAt, head.op);
      if (head.op === "contains_any" && list.items.some((x) => x.type !== "string")) throw new ParseError("LIST_TYPE", "contains any needs strings");
      add(1, head.op, k, list.next, { type: "list", items: list.items, value: list.items.map((x) => x.value), raw: null });
    }
    if (wordsAt(toks, k, ["is", "missing", "or", "null"])) add(1, "is_missing", k, k + 4, null);
    const word = (...w) => wordsAt(toks, k, w);
    const after = (n) => readLiteral(toks, k + n);
    const rules = [
      [2, "neq", ["is", "not", "equal", "to"]], [2, "neq", ["is", "something", "other", "than"]], [2, "lte", ["no", "more", "than"]],
      [2, "gte", ["at", "least"]], [2, "gt", ["more", "than"]], [2, "lt", ["less", "than"]],
      [3, "eq", ["is", "equal", "to"]], [3, "eq", ["equals"]], [3, "eq", ["equal", "to"]], [4, "eq", ["is"]],
    ];
    for (const [prio, op, w] of rules) {
      const lit = word(...w) && after(w.length);
      if (lit) add(prio, op, k, lit.next, lit);
    }
    const nm = numOrMoreAt(toks, k);
    if (nm) add(2, nm.op, k, nm.next, literalOf(toks[k], k + 1));
  }
  return out;
}
function pickComparator(toks, i, end) {
  const taken = [];
  for (const c of candidates(toks, i, end).sort((a, b) => a.prio - b.prio || a.start - b.start)) {
    if (!taken.some((t) => c.start < t.end && t.start < c.end)) taken.push(c);
  }
  if (taken.length > 1) throw new ParseError("MULTIPLE_COMPARATORS", "one clause holds two comparisons; it must be split by and/or");
  return taken[0] ?? null;
}

function buildLeaf(st, i, end) {
  const { toks, text, resolver } = st;
  const base = toks[i].start;
  const clause = text.slice(base, toks[end - 1].end);
  const cmp = pickComparator(toks, i, end);
  let request;
  if (cmp) {
    const s = toks[cmp.start].start - base, e = toks[cmp.end - 1].end - base;
    request = { kind: "compare", clause, subject: `${clause.slice(0, s)}${PLACEHOLDER}${clause.slice(e)}`.replace(/\s+/g, " ").trim(), matched: clause.slice(s, e), span: [s, e], comparator: cmp.op, literal: cmp.literal && stripNext(cmp.literal) };
  } else {
    if (toks.slice(i, end).some((t) => t.t === "W" && VAGUE.has(t.w))) throw new ParseError("UNSUPPORTED_COMPARATOR", `unsupported comparison wording in "${clause}"`);
    request = { kind: "bare", clause };
  }
  const res = resolver.resolve(request);
  if (!res) throw new ParseError("UNRESOLVED_SUBJECT", `no keyword for "${clause}"`, "unresolved");
  const fact = res.unknown ? UNKNOWN_FACT : res.fact;
  if (typeof fact !== "string") throw new ParseError("BAD_RESOLUTION", "resolver returned no fact");
  const [op, value] = "op" in res ? [res.op, res.value] : request.kind === "compare" ? [request.comparator, request.literal?.value] : [null, null];
  if (!OPS.has(op)) throw new ParseError("BAD_RESOLUTION", `resolver gave no usable operator for "${clause}"`);
  return op === "is_missing" ? { fact, op } : { fact, op, value };
}
const stripNext = ({ next, ...lit }) => ({ ...lit, items: lit.items?.map(stripNext) });

// ---- groups ----
function groupIntroAt(toks, p) {
  const eg = wordsAt(toks, p, ["all", "of", "an", "empty", "list", "of", "conditions"]) ? "all"
    : (wordsAt(toks, p, ["any", "one", "of", "an", "empty", "list", "of", "conditions"]) || wordsAt(toks, p, ["any", "of", "an", "empty", "list", "of", "conditions"])) ? "any" : null;
  if (eg) {
    let k = p + (isW(toks[p + 1], "one") ? 8 : 7);
    if (wordsAt(toks, k, ["are", "met"]) || wordsAt(toks, k, ["is", "met"])) k += 2;
    const { claim, next } = readClaim(toks, k);
    const want = eg === "all" ? "always" : "never";
    if (claim && claim !== want) throw new ParseError("EMPTY_GROUP_CLAIM", `an empty ${eg} is ${want} true, text says ${claim}`);
    return { kind: "empty", op: eg, next };
  }
  if (isW(toks[p], "both")) return { kind: "both", next: p + 1 };
  if (isW(toks[p], "either")) return { kind: "either", next: p + 1 };
  for (const [words, op] of [[["all", "of", "these"], "all"], [["all", "of", "the", "following"], "all"], [["any", "one", "of", "these"], "any"], [["any", "of", "these"], "any"], [["any", "one", "of", "the", "following"], "any"]]) {
    if (!wordsAt(toks, p, words)) continue;
    let k = p + words.length;
    if (isW(toks[k], "things") || isW(toks[k], "conditions")) k++;
    if (isS(toks[k], ":")) return { kind: "list", op, next: k + 1 };
  }
  if (toks[p]?.t === "W" && NUMBER_WORDS[toks[p].w] && isW(toks[p + 1], "things")) {
    let k = p + 2;
    if (wordsAt(toks, k, ["come", "together"])) k += 2;
    if (isS(toks[k], ":")) return { kind: "list", op: "all", count: NUMBER_WORDS[toks[p].w], next: k + 1 };
  }
  return null;
}
function skipLeadIn(st) { // "on top of both of those", "on top of that"
  const { toks } = st;
  if (!wordsAt(toks, st.p, ["on", "top", "of"])) return;
  let k = st.p + 3;
  if (isW(toks[k], "both") || isW(toks[k], "all")) k++;
  if (isW(toks[k], "of")) k++;
  if (["those", "these", "that", "them", "it"].some((w) => isW(toks[k], w))) k++;
  if (isS(toks[k], ",")) k++;
  st.p = k;
}
// Consumes "," / "and" / "or" / ", and" / ", or" when its kind is allowed; a bare comma counts as `commaKind`.
function nextSeparator(st, kinds, commaKind = "and") {
  const { toks } = st;
  let q = st.p;
  const comma = isS(toks[q], ",") || isS(toks[q], ";"); // ";" closes an open colon list, then separates like a comma
  if (comma) q++;
  let sep = null;
  st.explicit = false;
  if (isW(toks[q], "and") || isW(toks[q], "or")) { sep = toks[q++].w; st.explicit = true; }
  else if (comma) sep = commaKind;
  if (!sep || !kinds.includes(sep)) return null;
  st.p = q;
  return sep;
}

function parseItem(st) {
  skipLeadIn(st);
  const { toks } = st;
  if (st.p >= toks.length) throw new ParseError("DANGLING_SEPARATOR", "a condition is expected here");
  if (wordsAt(toks, st.p, ["it", "is", "not", "the", "case", "that"])) {
    st.p += 6;
    return { not: parseItem(st) };
  }
  const intro = groupIntroAt(toks, st.p);
  if (!intro) {
    const end = leafEnd(toks, st.p);
    if (end === st.p) throw new ParseError("EMPTY_CLAUSE", "empty clause");
    const leaf = buildLeaf(st, st.p, end);
    st.p = end;
    return leaf;
  }
  st.p = intro.next;
  if (intro.kind === "empty") return { [intro.op]: [] };
  if (intro.kind === "both") {
    const items = [parseItem(st)];
    if (!nextSeparator(st, ["and"])) throw new ParseError("BOTH_NEEDS_AND", '"both" needs "and"');
    items.push(parseItem(st));
    return { all: items };
  }
  if (intro.kind === "either") {
    const items = [parseItem(st)];
    // an explicit "or" closes the either-list, so the enclosing list keeps its own commas
    while (nextSeparator(st, ["or"], "or")) {
      items.push(parseItem(st));
      if (st.explicit) break;
    }
    if (items.length < 2) throw new ParseError("EITHER_NEEDS_OR", '"either" needs "or"');
    return { any: items };
  }
  const items = [parseItem(st)];
  const sepKind = intro.op === "all" ? "and" : "or";
  while (intro.count === undefined || items.length < intro.count) {
    const save = st.p;
    if (isS(toks[st.p], ";")) break; // an explicit semicolon ends the list; the enclosing level takes the next clause
    const sep = nextSeparator(st, ["and", "or"], sepKind);
    if (!sep) break;
    if (sep !== sepKind) { st.p = save; break; } // a connector of the other kind belongs to the enclosing group
    if (st.p >= toks.length) { st.p = save; throw new ParseError("DANGLING_SEPARATOR", "list ends with a separator"); }
    items.push(parseItem(st));
  }
  if (intro.count !== undefined && items.length !== intro.count) throw new ParseError("LIST_COUNT_MISMATCH", `said ${intro.count} things, found ${items.length}`);
  return { [intro.op]: items };
}
function parseSequence(st) {
  const items = [parseItem(st)];
  let kind = null;
  while (st.p < st.toks.length) {
    const sep = nextSeparator(st, ["and", "or"]);
    if (!sep) break;
    if (kind && kind !== sep) throw new ParseError("MIXED_CONNECTORS", 'bare "and" and "or" at one level');
    kind = sep;
    items.push(parseItem(st));
  }
  if (items.length === 1) return items[0];
  if (kind === "or") throw new ParseError("BARE_OR", 'a bare "or" between conditions needs "either"');
  return { all: items };
}

export function nestingDepth(node) {
  if (node.not) return 1 + nestingDepth(node.not);
  const kids = node.all ?? node.any;
  return kids ? 1 + Math.max(0, ...kids.map(nestingDepth)) : 0;
}

// ---- outcome ----
function findOutcome(toks) {
  const removed = new Set();
  const found = { decision: [], reason: [], freeze: [], stop: [] };
  const mark = (i, n) => { for (let k = 0; k < n; k++) removed.add(i + k); };
  const markAnd = (i) => { if (isW(toks[i - 1], "and")) removed.add(i - 1); };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t !== "W" || removed.has(i)) continue;
    if (["approve", "hold", "decline"].includes(t.w) && isW(toks[i + 1], "it")) {
      const n = t.w === "hold" && wordsAt(toks, i + 2, ["for", "the", "analysts"]) ? 5 : 2;
      found.decision.push(t.w.toUpperCase()); mark(i, n); i += n - 1;
    } else if (t.w === "as" || wordsAt(toks, i, ["with", "no", "fraud", "reason"])) {
      if (t.w === "with") { found.reason.push("NONE"); mark(i, 4); i += 3; continue; }
      const j = isW(toks[i + 1], "a") || isW(toks[i + 1], "an") ? i + 2 : i + 1;
      const hit = REASONS.find(([ph]) => wordsAt(toks, j, ph));
      if (hit) { found.reason.push(hit[1]); mark(i, j + hit[0].length - i); i = j + hit[0].length - 1; }
    } else if (wordsAt(toks, i, ["freeze", "the", "account"])) {
      found.freeze.push(true); markAnd(i); mark(i, 3); i += 2;
    } else if (wordsAt(toks, i, ["don't", "check", "any", "further", "rules"]) || wordsAt(toks, i, ["do", "not", "check", "any", "further", "rules"])) {
      const n = isW(t, "do") ? 6 : 5;
      found.stop.push(true); markAnd(i); mark(i, n); i += n - 1;
    } else if (wordsAt(toks, i, ["keep", "checking", "the", "rest"])) {
      found.stop.push(false); markAnd(i); mark(i, 4); i += 3;
    } else if (isW(t, "once") && ["that", "it", "this"].some((w) => isW(toks[i + 1], w)) && isW(toks[i + 2], "matches")) {
      mark(i, isS(toks[i + 3], ",") ? 4 : 3); i += 2;
    }
  }
  return { removed, found };
}
function trimCondition(kept) {
  let a = 0, b = kept.length;
  while (a < b && ((kept[a].tok.t === "W" && LEAD_TRIM.has(kept[a].tok.w)) || (kept[a].tok.t === "S" && [",", ";"].includes(kept[a].tok.s)))) a++;
  while (b > a && ((kept[b - 1].tok.t === "W" && TRAIL_TRIM.has(kept[b - 1].tok.w)) || (kept[b - 1].tok.t === "S" && [",", ";", ":"].includes(kept[b - 1].tok.s)))) b--;
  return kept.slice(a, b);
}

export function parseRuleText(text, resolver) {
  try {
    return { ok: true, ...parseOrThrow(text, resolver) };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, error: { code: e.code, message: e.message, kind: e.kind } };
    throw e;
  }
}

function parseOrThrow(text, resolver) {
  if (typeof text !== "string") throw new ParseError("EMPTY_TEXT", "rule text must be a string");
  const all = tokenize(text);
  if (!all.length) throw new ParseError("EMPTY_TEXT", "rule text is empty");
  const sentences = [[]];
  for (const tok of all) { if (isS(tok, ".")) sentences.push([]); else sentences.at(-1).push(tok); }
  const found = { decision: [], reason: [], freeze: [], stop: [] };
  const conditions = [];
  for (const toks of sentences.filter((s) => s.length)) {
    const o = findOutcome(toks);
    for (const k of Object.keys(found)) found[k].push(...o.found[k]);
    const kept = trimCondition(toks.map((tok, idx) => ({ tok, idx })).filter((x) => !o.removed.has(x.idx)));
    if (!kept.length || kept.every((x) => x.tok.t === "W" && FILLER.has(x.tok.w))) continue;
    if (kept.some((x, n) => n && x.idx !== kept[n - 1].idx + 1)) throw new ParseError("OUTCOME_INSIDE_CONDITION", "outcome words sit in the middle of the condition");
    conditions.push(kept.map((x) => x.tok));
  }
  if (found.decision.length !== 1) throw new ParseError(found.decision.length ? "MULTIPLE_DECISIONS" : "NO_DECISION", `found ${found.decision.length} decisions`);
  if (found.reason.length !== 1) throw new ParseError(found.reason.length ? "MULTIPLE_REASONS" : "NO_REASON", `found ${found.reason.length} reasons`);
  if (found.stop.length !== 1) throw new ParseError(found.stop.length ? "MULTIPLE_STOPS" : "NO_STOP", `found ${found.stop.length} stop clauses`);
  if (found.freeze.length > 1) throw new ParseError("MULTIPLE_FREEZES", "freeze said twice");
  const freeze = found.freeze.length === 1;
  if (freeze && found.decision[0] !== "DECLINE") throw new ParseError("FREEZE_ON_NON_DECLINE", "freeze is only for decline rules");
  if (conditions.length !== 1) throw new ParseError(conditions.length ? "MULTIPLE_CONDITION_SENTENCES" : "NO_CONDITION", `found ${conditions.length} condition sentences`);
  const st = { toks: conditions[0], text, resolver, p: 0 };
  const when = parseSequence(st);
  if (st.p < st.toks.length) throw new ParseError("TRAILING_TEXT", `unparsed text from "${text.slice(st.toks[st.p].start)}"`);
  if (nestingDepth(when) > MAX_NESTING) throw new ParseError("NESTING_TOO_DEEP", `more than ${MAX_NESTING} nested groups`);
  return { when, then: { decision: found.decision[0], reason: found.reason[0], freeze }, stop: found.stop[0] };
}

// Metadata (id, priority, enabled) comes only from the ruleset JSON, never from the text.
export function parseRule(rule, resolver) {
  const res = parseRuleText(rule.text, resolver);
  return res.ok ? { ok: true, rule: { id: rule.id, priority: rule.priority, enabled: rule.enabled, when: res.when, then: res.then, stop: res.stop } } : res;
}
