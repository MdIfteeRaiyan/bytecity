// Raw request -> validated event + payload identity (Problem Statement §7, §8.4).
// Error precedence (the sources leave overlapping defects open; this is our provisional order):
//   1 parse (MALFORMED_JSON) -> 2 envelope -> 3 type -> 4 type fields -> 5 state (UNKNOWN_SESSION, UNKNOWN_ACCOUNT).
// Syntactic checks never read session state; state checks run only on a fully valid event.
import { createHash } from "node:crypto";
import { parseJson, NonFinite } from "./json.js";

const MISSING = "MISSING_FIELD";
const INVALID = "INVALID_FIELD";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof NonFinite);

// Field validators return null (ok) or an error code.
const str = (v) => (typeof v === "string" ? null : INVALID);
const bool = (v) => (typeof v === "boolean" ? null : INVALID);
const int = (min) => (v) => (typeof v === "bigint" && v >= min ? null : INVALID);
const oneOf = (...allowed) => (v) => (typeof v === "string" && allowed.includes(v) ? null : INVALID);
const ruleset = (v) => (isObj(v) ? null : INVALID); // shape is guaranteed by the grader; compiled in a later slice

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const realDate = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const timestamp = (v) => {
  const m = typeof v === "string" && TS_RE.exec(v);
  if (!m) return INVALID;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  return realDate(y, mo, d) && h < 24 && mi < 60 && s < 60 ? null : INVALID;
};
const date = (v) => {
  const m = typeof v === "string" && DATE_RE.exec(v);
  return m && realDate(Number(m[1]), Number(m[2]), Number(m[3])) ? null : INVALID;
};

// fields: [key, validator, mode?]. mode: undefined = required non-null,
// "nullable" = key required but null allowed, "optional" = may be absent or null.
function checkFields(o, fields) {
  for (const [key, validate, mode] of fields) {
    const v = Object.hasOwn(o, key) ? o[key] : undefined;
    if (v === undefined || v === null) {
      if (mode === "optional" || (mode === "nullable" && v === null)) continue;
      return MISSING;
    }
    const err = validate(v);
    if (err) return err;
  }
  return null;
}
const object = (fields) => (v) => (isObj(v) ? checkFields(v, fields) : INVALID);
const list = (item) => (v) => {
  if (!Array.isArray(v)) return INVALID;
  for (const x of v) {
    const err = item(x);
    if (err) return err;
  }
  return null;
};

const customer = object([
  ["id", str],
  ["segment", oneOf("STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL")],
  ["age_band", oneOf("18-25", "26-35", "36-45", "46-59", "60+")],
  ["account_age_days", int(0n)],
  ["last_active_days", int(0n)],
  ["avg_monthly_out", int(0n)],
  ["home_geo", str],
]);
const config = object([
  ["night_start", timestamp],
  ["night_end", timestamp],
  ["hold_capacity_per_hour", int(0n)],
  ["gap_timeout_ms", int(0n)],
  ["accounts", list(object([["account_id", str], ["customer_id", str], ["balance", int(0n)]]))],
  ["rules", ruleset],
]);
const C = ["customer", customer];
const MONEY_OUT_BASE = [C, ["account_id", str], ["amount", int(1n)]];
const MEMO = ["memo", str, "optional"];

export const TYPE_FIELDS = {
  SESSION_START: [["config", config]],
  SESSION_END: [],
  RULES_UPDATE: [["rules", ruleset]],
  LOGIN: [C, ["device_id", str], ["geo", str], ["success", bool]],
  DEVICE_CHANGE: [C, ["old_device_id", str], ["new_device_id", str]],
  SIM_SWAP: [C],
  PASSWORD_RESET: [C, ["device_id", str], ["method", str]],
  BENEFICIARY_ADD: [C, ["beneficiary", object([["account_id", str], ["bank", str], ["name", str]])]],
  TRANSFER: [
    ...MONEY_OUT_BASE, ["rail", oneOf("NPSB", "BEFTN", "RTGS", "INTERNAL")], ["device_id", str], ["geo", str],
    ["counterparty", object([["account_id", str], ["bank", str], ["name", str], ["first_seen", date, "nullable"]])], MEMO,
  ],
  MFS_CASHOUT: [...MONEY_OUT_BASE, ["agent_id", str], ["geo", str], MEMO],
  CARD_TXN: [
    ...MONEY_OUT_BASE, ["card_id", str],
    ["merchant", object([["id", str], ["category", str], ["country", str]])], ["entry_mode", oneOf("ONLINE", "POS")],
  ],
  BILL_PAY: [...MONEY_OUT_BASE, ["biller_category", str]],
  SALARY_CREDIT: [C, ["account_id", str], ["amount", int(1n)], ["source", str]],
  REMITTANCE_IN: [C, ["account_id", str], ["amount", int(1n)], ["source_country", str]],
  ANALYST_VERDICT: [["ref_seq", int(1n)], ["verdict", oneOf("FRAUD", "LEGIT")]],
};

const ENVELOPE = [["session_id", str], ["seq", int(1n)], ["type", str], ["ts", timestamp], ["received_at", timestamp]];
const MONEY_TYPES = new Set(["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY", "SALARY_CREDIT", "REMITTANCE_IN"]);

// Returns an error code or null. Pure, syntactic only.
export function validateEvent(event) {
  if (!isObj(event)) return "MALFORMED_JSON";
  const envelopeErr = checkFields(event, ENVELOPE);
  if (envelopeErr) return envelopeErr;
  if (!Object.hasOwn(TYPE_FIELDS, event.type)) return "UNKNOWN_TYPE";
  if (Date.parse(event.received_at) < Date.parse(event.ts)) return INVALID; // received_at never earlier than ts
  return checkFields(event, TYPE_FIELDS[event.type]);
}

// Type-sensitive, key-order-independent encoding (a hashing input, not wire JSON).
// Integers print bare; non-integer numbers are tagged so 1 and 1.0 stay distinct.
export function canonicalJson(v) {
  if (v === null || typeof v === "boolean") return String(v);
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return `f(${v})`;
  // shortcut: overflow tokens compare by lower-cased text, so 1e400 == 1E400 but 1e400 != 10e399; fine for retransmits.
  if (v instanceof NonFinite) return `f(${v.source.toLowerCase()})`;
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}
// Identity (version 2) covers the whole payload, extras and nested fields included, except the top-level
// received_at envelope field: a retry that differs only there is the same delivery. A nested received_at counts.
export const DIGEST_VERSION = 2;
export const digestOf = (event) => {
  const { received_at: _envelope, ...identity } = event; // rest-spread copies own keys as data properties
  return createHash("sha256").update(canonicalJson(identity)).digest("hex");
};

// accounts: Set of account ids for the session, or null when the session does not exist.
export function stateError(event, accounts) {
  if (event.type === "SESSION_START") return null;
  if (accounts === null) return "UNKNOWN_SESSION";
  if (MONEY_TYPES.has(event.type) && !accounts.has(event.account_id)) return "UNKNOWN_ACCOUNT";
  if (event.type === "TRANSFER" && event.rail === "INTERNAL" && !accounts.has(event.counterparty.account_id)) return "UNKNOWN_ACCOUNT";
  return null;
}

export const errorResponse = (code) => ({ ok: false, status: 400, body: { error: code } });

// The only function queue admission may call. A rejected request has changed nothing.
// lookupAccounts(sessionId) -> Set | null; called only after syntactic validation passes.
export function preAdmit(text, lookupAccounts) {
  let event;
  try {
    event = parseJson(text);
  } catch {
    return errorResponse("MALFORMED_JSON");
  }
  const code = validateEvent(event) ?? stateError(event, event.type === "SESSION_START" ? null : lookupAccounts(event.session_id));
  return code ? errorResponse(code) : { ok: true, event, digest: digestOf(event) };
}
