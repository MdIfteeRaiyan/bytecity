// Pure typed conditions; never evaluate downloaded/generated executable code.
import { strictEq, isInt, jsonType } from "./features.js";

const norm = (s) => s.normalize("NFC").toLowerCase();

export function evalLeaf(fact, op, value) {
  if (op === "is_missing") return fact === null || fact === undefined;
  if (fact === null || fact === undefined) return false;
  switch (op) {
    case "eq": return strictEq(fact, value);
    case "neq": return jsonType(fact) === jsonType(value) && !strictEq(fact, value);
    case "gt": case "gte": case "lt": case "lte": {
      if (!isInt(fact) || !isInt(value)) return false;
      return op === "gt" ? fact > value : op === "gte" ? fact >= value : op === "lt" ? fact < value : fact <= value;
    }
    case "in": case "not_in": {
      if (!Array.isArray(value) || !(typeof fact === "string" || typeof fact === "boolean" || isInt(fact))) return false;
      const has = value.some((item) => strictEq(fact, item));
      return op === "in" ? has : !has;
    }
    case "contains_any": {
      if (typeof fact !== "string" || !Array.isArray(value) || !value.every((x) => typeof x === "string")) return false;
      const hay = norm(fact);
      return value.some((x) => hay.includes(norm(x)));
    }
    default: return false;
  }
}

export function evaluate(cond, read) {
  if ("all" in cond) return cond.all.every((c) => evaluate(c, read));
  if ("any" in cond) return cond.any.some((c) => evaluate(c, read));
  if ("not" in cond) return !evaluate(cond.not, read);
  return evalLeaf(read(cond.fact), cond.op, cond.value);
}

export function referencedFacts(cond) {
  if ("fact" in cond) return new Set([cond.fact]);
  if ("not" in cond) return referencedFacts(cond.not);
  const out = new Set();
  for (const c of cond.all ?? cond.any ?? []) for (const f of referencedFacts(c)) out.add(f);
  return out;
}
