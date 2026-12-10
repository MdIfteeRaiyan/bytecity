// Closed-world Night Watch keyword registry (Rule Language §1.5-1.6, §2).
// Pure helpers. History = already-processed, valid, unique events in seq order
// (incl. declined/held). Unknown keywords and missing values resolve to null.
// Integers are BigInt (see json.js). A non-integer JSON number stays Number and is never an integer.

export const OUT = new Set(["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"]);
const CARD = new Set(["CARD_TXN"]);
const CASH = new Set(["MFS_CASHOUT"]);
const LOGIN = new Set(["LOGIN"]);
const TRANSFER = new Set(["TRANSFER"]);
export const ACCOUNT = "account_id";
export const CUSTOMER = "customer.id";
export const PAYEE = "counterparty.account_id";
const DEVICE = "device_id";
const CARD_KEY = "card_id";

export const EVENT_FIELDS = new Set(`
type amount account_id customer.id customer.segment customer.age_band
customer.account_age_days customer.last_active_days customer.avg_monthly_out
customer.home_geo geo device_id rail memo counterparty.account_id
counterparty.bank counterparty.name counterparty.first_seen agent_id card_id
merchant.id merchant.category merchant.country entry_mode biller_category
source source_country success old_device_id new_device_id method
beneficiary.account_id beneficiary.bank beneficiary.name ref_seq verdict
`.split(/\s+/).filter(Boolean));

export const BUILTINS = new Set(`
account.balance txn.hour txn.geo_is_home txn.amount_pct_of_monthly_avg
counterparty.is_new counterparty.first_seen_days counterparty.confirmed_fraud
counterparty.mins_since_beneficiary_add
`.split(/\s+/).filter(Boolean));

export function jsonType(v) {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v === "bigint" ? "integer" : typeof v; // boolean, number (non-integer), string, object
}

export const isInt = (v) => typeof v === "bigint";

export function strictEq(a, b) {
  return jsonType(a) === jsonType(b) && a === b;
}

// Dotted-path read. Absent or null -> null.
export function get(obj, path) {
  let cur = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, part)) return null;
    cur = cur[part];
  }
  return cur === undefined ? null : cur;
}

// ts is always YYYY-MM-DDTHH:MM:SS+06:00 (validated upstream).
export const timestamp = (event) => Date.parse(event.ts);

const spec = (key, types, mode, window = null, includeCurrent = false, field = null, predicate = null) =>
  ({ key, types, mode, window, includeCurrent, field, predicate });

export const FEATURES = {
  "f.agents_90m": spec(ACCOUNT, CASH, "distinct", 90, true, "agent_id"),
  "f.bills_20m": spec(ACCOUNT, new Set(["BILL_PAY"]), "count", 20),
  "f.card_30m": spec(CARD_KEY, CARD, "count", 30),
  "f.card_cnt_5m": spec(CARD_KEY, CARD, "count", 5),
  "f.card_count_10m": spec(CARD_KEY, CARD, "count", 10),
  "f.card_max_120m": spec(CARD_KEY, CARD, "max", 120, true, "amount"),
  "f.card_max_30m": spec(CARD_KEY, CARD, "max", 30, false, "amount"),
  "f.card_txn_15m": spec(CARD_KEY, CARD, "count", 15),
  "f.cash_count_60m": spec(CUSTOMER, CASH, "count", 60),
  "f.cash_max_45m": spec(ACCOUNT, CASH, "max", 45, false, "amount"),
  "f.cashouts_10m": spec(ACCOUNT, CASH, "count", 10),
  "f.cp_senders_30m": spec(PAYEE, TRANSFER, "distinct", 30, true, ACCOUNT),
  "f.cust_amt_60m": spec(CUSTOMER, new Set(["TRANSFER", "LOGIN"]), "sum", 60, false, "amount"),
  "f.dev_big_60m": spec(DEVICE, new Set(["TRANSFER", "MFS_CASHOUT"]), "count", 60, false, null, "big"),
  "f.dev_fail_30m": spec(DEVICE, LOGIN, "count", 30, false, null, "failed"),
  "f.dev_people_60m": spec(DEVICE, new Set(["LOGIN", "TRANSFER"]), "distinct", 60, false, CUSTOMER),
  "f.devices_60m": spec(CUSTOMER, LOGIN, "distinct", 60, false, DEVICE),
  "f.failed_25m": spec(CUSTOMER, LOGIN, "count", 25, false, null, "failed"),
  "f.last_memo": spec(ACCOUNT, TRANSFER, "latest", null, false, "memo"),
  "f.last_out_memo": spec(ACCOUNT, new Set(["TRANSFER", "MFS_CASHOUT"]), "latest", null, false, "memo"),
  "f.last_reset_method": spec(CUSTOMER, new Set(["PASSWORD_RESET"]), "latest", null, false, "method"),
  "f.mins_since_device_change": spec(CUSTOMER, new Set(["DEVICE_CHANGE"]), "since"),
  "f.mins_since_fail": spec(CUSTOMER, LOGIN, "since", null, false, null, "failed"),
  "f.mins_since_login": spec(CUSTOMER, LOGIN, "since", null, false, null, "success"),
  "f.mins_since_out": spec(ACCOUNT, OUT, "since"),
  "f.mins_since_reset": spec(CUSTOMER, new Set(["PASSWORD_RESET"]), "since"),
  "f.mins_since_sim_swap": spec(CUSTOMER, new Set(["SIM_SWAP"]), "since"),
  "f.new_device": spec(CUSTOMER, new Set(["DEVICE_CHANGE"]), "latest", null, false, "new_device_id"),
  "f.out_cnt_60m": spec(ACCOUNT, OUT, "count", 60),
  "f.out_new_sum_90m": spec(ACCOUNT, TRANSFER, "sum", 90, false, "amount", "new_payee"),
  "f.out_sum_30m_inc": spec(ACCOUNT, OUT, "sum", 30, true, "amount"),
  "f.payers_60m": spec(PAYEE, TRANSFER, "distinct", 60, false, ACCOUNT),
  "f.senders_15m": spec(PAYEE, TRANSFER, "distinct", 15, true, ACCOUNT),
  "f.senders_to_cp_60m": spec(PAYEE, TRANSFER, "distinct", 60, true, ACCOUNT),
  "f.small_card_10m": spec(CARD_KEY, CARD, "count", 10, false, null, "small"),
  "f.tr_max_60m": spec(ACCOUNT, TRANSFER, "max", 60, false, "amount"),
};
for (const n of [20, 30, 45, 60]) FEATURES[`f.failed_logins_${n}m`] = spec(CUSTOMER, LOGIN, "count", n, false, null, "failed");
for (const n of [10, 15, 20, 25, 30]) FEATURES[`f.out_count_${n}m`] = spec(ACCOUNT, OUT, "count", n);
for (const n of [15, 30, 60, 90]) FEATURES[`f.out_sum_${n}m`] = spec(ACCOUNT, OUT, "sum", n, false, "amount");

export const KEYWORDS = new Set([
  ...[...EVENT_FIELDS].map((p) => `event.${p}`),
  ...BUILTINS,
  ...Object.keys(FEATURES),
]);

function passes(event, predicate) {
  switch (predicate) {
    case null: return true;
    case "failed": return get(event, "success") === false;
    case "success": return get(event, "success") === true;
    case "new_payee": return get(event, "counterparty.first_seen") === null;
    default: {
      const amount = get(event, "amount");
      if (!isInt(amount)) return false;
      return predicate === "big" ? amount >= 10_000n : amount <= 100n;
    }
  }
}

export function computeFeature(name, event, history) {
  const f = Object.hasOwn(FEATURES, name) ? FEATURES[name] : null;
  if (f === null) return null;
  const key = get(event, f.key);
  if (key === null) return null;
  const now = timestamp(event);
  const candidates = [];
  for (const past of history) {
    if (!f.types.has(past.type) || !strictEq(get(past, f.key), key) || !passes(past, f.predicate)) continue;
    const elapsed = (now - timestamp(past)) / 1000;
    if (elapsed >= 0 && (f.window === null || elapsed <= f.window * 60)) candidates.push(past);
  }
  if (f.includeCurrent && f.types.has(event.type) && passes(event, f.predicate)) candidates.push(event);

  const last = candidates[candidates.length - 1];
  switch (f.mode) {
    case "count": return BigInt(candidates.length);
    case "latest": return last ? get(last, f.field) : null;
    case "since": return last ? BigInt(Math.floor((now - timestamp(last)) / 60000)) : null;
  }
  const values = candidates.map((e) => get(e, f.field)).filter((v) => v !== null);
  if (f.mode === "distinct") return BigInt(new Set(values.map((v) => `${jsonType(v)}:${String(v)}`)).size);
  const ints = values.filter(isInt);
  if (f.mode === "sum") return ints.reduce((a, b) => a + b, 0n);
  if (f.mode === "max") return ints.length ? ints.reduce((a, b) => (a > b ? a : b)) : null;
  throw new Error(`Unhandled feature mode: ${f.mode}`);
}

const DAY_MS = 86_400_000;

// Pre-event state. `history` must be an array (re-read across facts).
export function readFact(name, event, history, balances, confirmedFraud) {
  if (name.startsWith("event.")) {
    const path = name.slice(6);
    return EVENT_FIELDS.has(path) ? get(event, path) : null;
  }
  if (Object.hasOwn(FEATURES, name)) return computeFeature(name, event, history);
  if (!BUILTINS.has(name) || !OUT.has(event.type)) return null;

  switch (name) {
    case "account.balance": {
      const b = balances.get(get(event, "account_id"));
      return b === undefined ? null : b;
    }
    case "txn.hour": return BigInt(event.ts.slice(11, 13));
    case "txn.geo_is_home": {
      const geo = get(event, "geo");
      const home = get(event, "customer.home_geo");
      return geo !== null && home !== null ? strictEq(geo, home) : null;
    }
    case "txn.amount_pct_of_monthly_avg": {
      const amount = get(event, "amount");
      const avg = get(event, "customer.avg_monthly_out");
      if (!isInt(amount) || !isInt(avg)) return null;
      return (amount * 100n) / (avg > 1n ? avg : 1n);
    }
  }
  if (event.type !== "TRANSFER") return null;
  const seen = get(event, "counterparty.first_seen");
  const payee = get(event, PAYEE);
  switch (name) {
    case "counterparty.is_new": return seen === null;
    case "counterparty.first_seen_days":
      return seen === null ? null : BigInt(Math.round((Date.parse(`${event.ts.slice(0, 10)}T00:00:00Z`) - Date.parse(`${seen}T00:00:00Z`)) / DAY_MS));
    case "counterparty.confirmed_fraud": return payee !== null && confirmedFraud.has(payee);
    case "counterparty.mins_since_beneficiary_add": {
      const customer = get(event, CUSTOMER);
      for (let i = history.length - 1; i >= 0; i--) {
        const past = history[i];
        if (past.type === "BENEFICIARY_ADD" && strictEq(get(past, CUSTOMER), customer) && strictEq(get(past, "beneficiary.account_id"), payee)) {
          return BigInt(Math.floor((timestamp(event) - timestamp(past)) / 60000));
        }
      }
      return null;
    }
  }
  return null;
}
