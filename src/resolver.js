// Subject resolver (Rule Language §1.5-1.7, §2). Maps the SUBJECT TEXT of one clause to exactly one keyword.
// Deterministic; no model; never looks at rule ids, reason codes or memos. Three outcomes:
//   { fact, ... }     a keyword of the table
//   { unknown: true } the phrase is a well-formed description of something the table does not define
//                     (an undefined window, a risk score, ...): it reads a missing fact (RL §1.6 item 5)
//   null              the phrase cannot be understood: the parser reports UNRESOLVED_SUBJECT
import { FEATURES } from "./features.js";

const PH = "⟨_⟩";
const norm = (s) => s.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ").trim();
const eq = (fact, value) => ({ fact, op: "eq", value });

// ---- event types, as spoken ----
const TYPE_WORDS = [
  ["TRANSFER", /\btransfers?\b/g], ["MFS_CASHOUT", /\b(?:mfs )?cash-?outs?\b/g], ["CARD_TXN", /\bcard (?:payments?|transactions?|purchases?)\b/g],
  ["BILL_PAY", /\bbill payments?\b/g], ["LOGIN", /\blog(?:s|ged)? ?in\b|\blogins?\b|\bsign-?ins?\b/g],
  ["DEVICE_CHANGE", /\bdevice changes?\b|\bchanged (?:their|the) device\b/g], ["SIM_SWAP", /\bsim\b/g],
  ["PASSWORD_RESET", /\bpassword resets?\b|\bpassword was reset\b|\breset (?:their|the) password\b/g],
];
const OUT_TYPES = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];
const EVENT_TYPE_NAMES = { transfer: "TRANSFER", "mfs cash-out": "MFS_CASHOUT", "cash-out": "MFS_CASHOUT", "card payment": "CARD_TXN", "bill payment": "BILL_PAY", login: "LOGIN", "device change": "DEVICE_CHANGE", "sim swap": "SIM_SWAP", "password reset": "PASSWORD_RESET", "beneficiary add": "BENEFICIARY_ADD", "salary credit": "SALARY_CREDIT", "incoming remittance": "REMITTANCE_IN", "analyst verdict": "ANALYST_VERDICT" };

function typesOf(s) {
  const found = new Set();
  let rest = s;
  for (const [t, re] of TYPE_WORDS) {
    re.lastIndex = 0;
    if (re.test(s)) { found.add(t); rest = rest.replace(re, " "); }
  }
  if (/\boutgoing (?:payments?|money|amounts?|spending)\b|\bmoney going out\b/.test(s)) OUT_TYPES.forEach((t) => found.add(t));
  if (!found.size && /\bpayee\b/.test(s) && /\b(?:paid|sent|senders?|payers?|pay)\b/.test(s)) found.add("TRANSFER"); // people paying a payee are transfers
  return { types: [...found].sort().join(","), rest };
}

// ---- features ----
const CATALOG = Object.entries(FEATURES).map(([kw, f]) => ({ kw, mode: f.mode, types: [...f.types].sort().join(","), key: f.key, window: f.window, inc: f.includeCurrent, field: f.field, filter: f.predicate }));
const DISTINCT_FIELDS = [[/\bagents?\b/, "agent_id"], [/\b(?:accounts?|senders?|payers?)\b/, "account_id"], [/\b(?:customers?|people|persons?)\b/, "customer.id"], [/\bdevices?\b/, "device_id"]];
const SINCE_CUES = /\bago\b|\bsince\b|swapped|\bminutes?\b|\blatest\b|\blast\b|\bmost recent\b/;

function measureOf(s) {
  if (/\bdifferent\b/.test(s)) return "distinct";
  if (/\b(?:latest|last|most recent)\b/.test(s) && /\b(?:memo|note|method|new device)\b/.test(s)) return "latest";
  if (/\b(?:sum|total)\b/.test(s)) return "sum";
  if (/\b(?:largest|biggest|highest|maximum)\b/.test(s)) return "max";
  if (/\bnumber of\b|\bhow many\b|\bcount\b|\btimes\b/.test(s) || new RegExp(`${PH} (?:\\w+ ){0,3}(?:payments?|transfers?|cash-?outs?|logins?|log ?ins?|attempts)`).test(s)) return "count";
  return "since";
}
function keyOf(rest) {
  const r = rest.replace(/(?:new|first-time) payees?|payees? (?:they |this customer |the customer |who )?(?:has |have )?never paid before/g, " ");
  if (/\bpayees?\b/.test(r)) return "counterparty.account_id";
  if (/\bdevice\b/.test(r)) return "device_id";
  if (/\bcard\b/.test(r)) return "card_id";
  if (/\baccount\b/.test(r)) return "account_id";
  if (/\bcustomer\b|\bthey\b|\btheir\b/.test(r)) return "customer.id";
  return null;
}
function describe(s, matched) {
  const { types, rest } = typesOf(s);
  if (!types) return null;
  const measure = measureOf(s);
  if (measure === "since" && !SINCE_CUES.test(`${s} ${matched}`)) return null; // e.g. "the memo of the transfer": an event field
  const d = { measure, types, window: null, inc: false, filter: null, field: null, key: null };
  const win = /(\d+) ?(?:minutes?|mins?)\b/.exec(s)?.[1];
  d.window = win === undefined ? null : Number(win);
  const excl = /\b(?:not|without|excluding|except)\b.{0,12}\b(?:counting|including|this|the current)\b|\bexcluding\b|\bearlier ones? only\b/.test(s);
  d.inc = !excl && /\b(?:including|counting|plus)\b.*\b(?:this|the current)\b|\balso counts?\b|\b(?:this|the current) (?:one|event|payment)\b.{0,12}\b(?:included|too|counts)\b/.test(s);
  if (/\bfail(?:ed|ure|ures)?\b|unsuccessful|did not work|didn't work/.test(s)) d.filter = "failed";
  else if (/\bsuccessful(?:ly)?\b|\bsucceeded\b|\bworked\b/.test(s)) d.filter = "success";
  else if (/\b(?:big|large|10000)\b/.test(s)) d.filter = "big";
  else if (/\b(?:small|tiny)\b|\b(?:at most|no more than|up to) 100\b|\b100 taka or less\b/.test(s)) d.filter = "small";
  else if (/(?:new|first-time) payees?|never paid before/.test(s) && measure === "sum") d.filter = "new_payee";
  if (measure === "distinct") {
    const fieldText = s.replace(/\bsame (?:payee )?account\b/g, " ");
    d.field = DISTINCT_FIELDS.find(([re]) => re.test(/different (\w+)/.exec(fieldText)?.[1] ?? ""))?.[1] ?? null;
  } else if (measure === "sum" || measure === "max") d.field = "amount";
  else if (measure === "latest") d.field = /\bmemo\b|\bnote\b/.test(s) ? "memo" : /\bmethod\b/.test(s) ? "method" : "new_device_id";
  if (measure === "since" && d.types === "LOGIN" && !d.filter) d.filter = "success"; // "last logged in" means a successful login
  d.key = measure === "distinct" ? null : keyOf(rest);
  return d;
}
function matchFeature(d) {
  let pool = CATALOG.filter((c) => c.mode === d.measure && c.types === d.types);
  if (!pool.length) return { unknown: true };
  const narrow = (pred) => { const had = pool.length; pool = pool.filter(pred); return had > 0 && pool.length === 0; };
  if (narrow((c) => (c.filter ?? null) === d.filter)) return { unknown: true };
  if (d.field && narrow((c) => c.field === d.field)) return { unknown: true };
  if (d.key && ["count", "sum", "max"].includes(d.measure) && narrow((c) => c.key === d.key)) return { unknown: true };
  if (narrow((c) => c.inc === d.inc)) return { unknown: true };
  if (d.measure !== "since" && d.measure !== "latest" && narrow((c) => c.window === d.window)) return { unknown: true };
  return pool.length === 1 ? { fact: pool[0].kw } : null; // several left: the phrase does not say enough
}

// ---- built-in facts ----
const BUILTIN_RULES = [
  [/\bbalance\b|could still spend|available (?:funds|money)/, "account.balance"],
  [/(?:percent|%|percentage).*(?:monthly|average)|(?:monthly|average).*(?:percent|%|percentage)/, "txn.amount_pct_of_monthly_avg"],
  [/(?:added|saved) (?:this|the) payee as a beneficiary|(?:since|after).*(?:added|saved) .*beneficiary/, "counterparty.mins_since_beneficiary_add"],
  [/\bfirst paid (?:this|the) payee\b.*\bdays?\b|\bdays?\b.*\bfirst paid\b/, "counterparty.first_seen_days"],
  [/\bhour\b|\bclock\b/, "txn.hour"],
];
function bare(c) {
  if (/(?:not|never|hasn't|has not|haven't) (?:yet )?been confirmed/.test(c)) return eq("counterparty.confirmed_fraud", false);
  if (/confirmed .*fraud|fraudster|known fraud/.test(c)) return eq("counterparty.confirmed_fraud", true);
  if (/never (?:paid|been paid)|(?:not|n't) paid .*before|first time (?:the customer |they )?(?:pay|paid|paying)|\bnew payee\b|payee is new/.test(c)) return eq("counterparty.is_new", true);
  if (/(?:has|have) (?:already )?paid (?:this payee |them |it )?before|already paid|known payee|payee is not new|not a new payee/.test(c)) return eq("counterparty.is_new", false);
  if (/away from (?:their |the customer's )?home|outside (?:their |the customer's )?(?:home|usual)|not (?:in|from) (?:their |the customer's )?(?:home|usual)/.test(c)) return eq("txn.geo_is_home", false);
  if (/(?:from|in) (?:their|the customer's) (?:home|usual)|made at home|at the customer's home/.test(c)) return eq("txn.geo_is_home", true);
  const rail = /\b(npsb|beftn|rtgs)\b/.exec(c)?.[1];
  if (rail) return eq("event.rail", rail.toUpperCase());
  if (/\binternal\b/.test(c) && /\b(?:transfer|rail)\b/.test(c)) return eq("event.rail", "INTERNAL");
  const seg = [[/\bstudents?\b/, "STUDENT"], [/\bsalaried\b/, "SALARIED"], [/\bbusiness\b/, "BUSINESS"], [/\belderly\b/, "ELDERLY"], [/\bexpat famil/, "EXPAT_FAMILY"], [/\bgeneral\b/, "GENERAL"]].find(([re]) => re.test(c));
  if (seg && /\bcustomers?\b/.test(c)) return eq("event.customer.segment", seg[1]);
  const band = /\b(18|26|36|46) ?(?:to|-) ?(25|35|45|59)\b/.exec(c);
  if (band && /\bage|aged\b/.test(c)) return eq("event.customer.age_band", `${band[1]}-${band[2]}`);
  if (/\bonline\b/.test(c) && /\bcard\b/.test(c)) return eq("event.entry_mode", "ONLINE");
  if (/point of sale|in person|\bpos\b|at a (?:shop|store)/.test(c) && /\bcard\b/.test(c)) return eq("event.entry_mode", "POS");
  if (/\blogin\b.*(?:worked|succeeded|was successful)/.test(c)) return eq("event.success", true);
  if (/\blogin\b.*(?:failed|did not work|didn't work)/.test(c)) return eq("event.success", false);
  if (/verdict (?:is|was) fraud|fraud verdict/.test(c)) return eq("event.verdict", "FRAUD");
  if (/verdict (?:is|was) legit|legit verdict/.test(c)) return eq("event.verdict", "LEGIT");
  const only = /^(?:it'?s |this is |the event is )?(?:a |an )?(transfer|mfs cash-?out|cash-?out|card payment|bill payment|login|device change|sim swap|password reset|beneficiary add|salary credit|incoming remittance|analyst verdict)$/.exec(c);
  if (only) return eq("event.type", EVENT_TYPE_NAMES[only[1].replace(/cash-?out/, "cash-out")]);
  return null;
}

// ---- event fields, most specific phrase first ----
const FIELD_RULES = [
  [/(?:beneficiary|saved payee).*\baccount\b|beneficiary'?s? account/, "event.beneficiary.account_id"], [/(?:beneficiary|saved payee).*\bbank\b/, "event.beneficiary.bank"], [/(?:beneficiary|saved payee).*\bname\b/, "event.beneficiary.name"],
  [/date.*first (?:paid|seen)|first (?:paid|seen).*date/, "event.counterparty.first_seen"], [/payee'?s? bank/, "event.counterparty.bank"], [/payee'?s? name|name of the payee/, "event.counterparty.name"],
  [/payee'?s? account|payee account|receiving account|account being paid/, "event.counterparty.account_id"],
  [/merchant.*(?:category|sells)|category of (?:the )?merchant/, "event.merchant.category"], [/merchant'?s? country|country of the merchant/, "event.merchant.country"],
  [/biller|kind of bill|bill (?:category|type)/, "event.biller_category"], [/entry mode|how the card was used/, "event.entry_mode"],
  [/source country|(?:remittance|money).*(?:came|comes|sent) from|remittance.*country/, "event.source_country"], [/who paid the salary|salary (?:source|payer|employer)|source of the salary/, "event.source"],
  [/device (?:before|prior to) the change|old device|previous device/, "event.old_device_id"], [/device after the change|new device/, "event.new_device_id"],
  [/\bmerchant\b/, "event.merchant.id"], [/\bmethod\b/, "event.method"], [/\bseq\b|reference|refers to/, "event.ref_seq"], [/\bverdict\b/, "event.verdict"],
  [/login (?:worked|succeeded|was successful)|whether the login|\bsuccess\b/, "event.success"], [/\bagent\b/, "event.agent_id"], [/\bcard\b/, "event.card_id"],
  [/\brail\b|sent over|payment network/, "event.rail"], [/\bmemo\b|\bnote\b|free text|text the customer wrote/, "event.memo"],
  [/account (?:was )?opened|account age|age of the account|how old the account/, "event.customer.account_age_days"], [/last active|active before tonight/, "event.customer.last_active_days"],
  [/\bsegment\b/, "event.customer.segment"], [/age band|\baged?\b/, "event.customer.age_band"],
  [/average monthly|monthly outgoing|monthly average/, "event.customer.avg_monthly_out"], [/home (?:city|district|geo\w*|location)|usual (?:city|district)/, "event.customer.home_geo"],
  [/\bgeo\b|where this event was made|\blocation\b|\bplace\b|\bcity\b|\bdistrict\b/, "event.geo"], [/\bdevice\b/, "event.device_id"],
  [/customer'?s? id|customer identifier/, "event.customer.id"], [/account id|account number|(?:customer's )?own account|account the money (?:leaves|comes)/, "event.account_id"],
  [/\bamount\b/, "event.amount"], [/(?:type|kind) of (?:the )?event|event type/, "event.type"],
];
const UNKNOWN_WORDS = /\brisk\b|\bscore\b|\brating\b|\bcredit\b|\bblacklist|\bip address\b|\bfraud likelihood\b|\bsuspicio/;

export function resolveSubject(request) {
  if (request.kind === "bare") return bare(norm(request.clause));
  const s = norm(request.subject);
  if (request.comparator === "gte" && request.literal?.value === 60n && /\baged?\b/.test(s)) return eq("event.customer.age_band", "60+");
  if (UNKNOWN_WORDS.test(s)) return { unknown: true };
  for (const [re, fact] of BUILTIN_RULES) if (re.test(s)) return { fact };
  if (/\b(?:latest|last|most recent|previous)\b.*\bmemo\b/.test(s) && !/\b(?:this|current)\b/.test(s)) return { fact: /cash-?out|outgoing/.test(s) ? "f.last_out_memo" : "f.last_memo" };
  const d = describe(s, norm(request.matched ?? ""));
  if (d) return matchFeature(d);
  for (const [re, fact] of FIELD_RULES) if (re.test(s)) return { fact };
  return null;
}
export const defaultResolver = Object.freeze({ resolve: resolveSubject });
