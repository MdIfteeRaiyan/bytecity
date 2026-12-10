"""Closed-world Night Watch keyword registry (Rule Language §1.5–1.6, §2).

All helpers are pure: history is the already-processed, valid, unique event
stream, including declined/held events. Never pass buffered or duplicate events.
Unknown keywords and missing values resolve to None. Values are JSON scalars.
"""
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Iterable, Mapping

OUT = frozenset({"TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"})
CARD = frozenset({"CARD_TXN"})
CASH = frozenset({"MFS_CASHOUT"})
LOGIN = frozenset({"LOGIN"})
TRANSFER = frozenset({"TRANSFER"})
ACCOUNT, CUSTOMER, DEVICE, CARD_KEY, PAYEE = (
    "account_id", "customer.id", "device_id", "card_id", "counterparty.account_id"
)

EVENT_FIELDS = frozenset("""
type amount account_id customer.id customer.segment customer.age_band
customer.account_age_days customer.last_active_days customer.avg_monthly_out
customer.home_geo geo device_id rail memo counterparty.account_id
counterparty.bank counterparty.name counterparty.first_seen agent_id card_id
merchant.id merchant.category merchant.country entry_mode biller_category
source source_country success old_device_id new_device_id method
beneficiary.account_id beneficiary.bank beneficiary.name ref_seq verdict
""".split())
BUILTINS = frozenset("""
account.balance txn.hour txn.geo_is_home txn.amount_pct_of_monthly_avg
counterparty.is_new counterparty.first_seen_days counterparty.confirmed_fraud
counterparty.mins_since_beneficiary_add
""".split())


def get(obj: Any, path: str) -> Any:
    for part in path.split("."):
        if not isinstance(obj, Mapping) or part not in obj:
            return None
        obj = obj[part]
    return obj


def json_type(v: Any) -> type:
    # Python bool subclasses int; JSON boolean and number are distinct.
    return type(v)


def strict_eq(a: Any, b: Any) -> bool:
    return json_type(a) is json_type(b) and a == b


def timestamp(event: Mapping) -> datetime:
    return datetime.fromisoformat(event["ts"])


@dataclass(frozen=True)
class Feature:
    key: str
    types: frozenset[str]
    mode: str
    window: int | None = None
    include_current: bool = False
    field: str | None = None
    predicate: str | None = None


def spec(key, types, mode, window=None, include_current=False, field=None, predicate=None):
    return Feature(key, frozenset(types), mode, window, include_current, field, predicate)


FEATURES = {
    "f.agents_90m": spec(ACCOUNT, CASH, "distinct", 90, True, "agent_id"),
    "f.bills_20m": spec(ACCOUNT, {"BILL_PAY"}, "count", 20),
    "f.card_30m": spec(CARD_KEY, CARD, "count", 30),
    "f.card_cnt_5m": spec(CARD_KEY, CARD, "count", 5),
    "f.card_count_10m": spec(CARD_KEY, CARD, "count", 10),
    "f.card_max_120m": spec(CARD_KEY, CARD, "max", 120, True, "amount"),
    "f.card_max_30m": spec(CARD_KEY, CARD, "max", 30, False, "amount"),
    "f.card_txn_15m": spec(CARD_KEY, CARD, "count", 15),
    "f.cash_count_60m": spec(CUSTOMER, CASH, "count", 60),
    "f.cash_max_45m": spec(ACCOUNT, CASH, "max", 45, False, "amount"),
    "f.cashouts_10m": spec(ACCOUNT, CASH, "count", 10),
    "f.cp_senders_30m": spec(PAYEE, TRANSFER, "distinct", 30, True, ACCOUNT),
    "f.cust_amt_60m": spec(CUSTOMER, {"TRANSFER", "LOGIN"}, "sum", 60, False, "amount"),
    "f.dev_big_60m": spec(DEVICE, {"TRANSFER", "MFS_CASHOUT"}, "count", 60, predicate="big"),
    "f.dev_fail_30m": spec(DEVICE, LOGIN, "count", 30, predicate="failed"),
    "f.dev_people_60m": spec(DEVICE, {"LOGIN", "TRANSFER"}, "distinct", 60, False, CUSTOMER),
    "f.devices_60m": spec(CUSTOMER, LOGIN, "distinct", 60, False, DEVICE),
    "f.failed_25m": spec(CUSTOMER, LOGIN, "count", 25, predicate="failed"),
    "f.last_memo": spec(ACCOUNT, TRANSFER, "latest", field="memo"),
    "f.last_out_memo": spec(ACCOUNT, {"TRANSFER", "MFS_CASHOUT"}, "latest", field="memo"),
    "f.last_reset_method": spec(CUSTOMER, {"PASSWORD_RESET"}, "latest", field="method"),
    "f.mins_since_device_change": spec(CUSTOMER, {"DEVICE_CHANGE"}, "since"),
    "f.mins_since_fail": spec(CUSTOMER, LOGIN, "since", predicate="failed"),
    "f.mins_since_login": spec(CUSTOMER, LOGIN, "since", predicate="success"),
    "f.mins_since_out": spec(ACCOUNT, OUT, "since"),
    "f.mins_since_reset": spec(CUSTOMER, {"PASSWORD_RESET"}, "since"),
    "f.mins_since_sim_swap": spec(CUSTOMER, {"SIM_SWAP"}, "since"),
    "f.new_device": spec(CUSTOMER, {"DEVICE_CHANGE"}, "latest", field="new_device_id"),
    "f.out_cnt_60m": spec(ACCOUNT, OUT, "count", 60),
    "f.out_new_sum_90m": spec(ACCOUNT, TRANSFER, "sum", 90, False, "amount", "new_payee"),
    "f.out_sum_30m_inc": spec(ACCOUNT, OUT, "sum", 30, True, "amount"),
    "f.payers_60m": spec(PAYEE, TRANSFER, "distinct", 60, False, ACCOUNT),
    "f.senders_15m": spec(PAYEE, TRANSFER, "distinct", 15, True, ACCOUNT),
    "f.senders_to_cp_60m": spec(PAYEE, TRANSFER, "distinct", 60, True, ACCOUNT),
    "f.small_card_10m": spec(CARD_KEY, CARD, "count", 10, predicate="small"),
    "f.tr_max_60m": spec(ACCOUNT, TRANSFER, "max", 60, False, "amount"),
}
for n in (20, 30, 45, 60):
    FEATURES[f"f.failed_logins_{n}m"] = spec(CUSTOMER, LOGIN, "count", n, predicate="failed")
for n in (10, 15, 20, 25, 30):
    FEATURES[f"f.out_count_{n}m"] = spec(ACCOUNT, OUT, "count", n)
for n in (15, 30, 60, 90):
    FEATURES[f"f.out_sum_{n}m"] = spec(ACCOUNT, OUT, "sum", n, False, "amount")

KEYWORDS = frozenset("event." + p for p in EVENT_FIELDS) | BUILTINS | FEATURES.keys()


def passes(event: Mapping, predicate: str | None) -> bool:
    if predicate is None:
        return True
    if predicate == "failed":
        return get(event, "success") is False
    if predicate == "success":
        return get(event, "success") is True
    if predicate == "new_payee":
        return get(event, "counterparty.first_seen") is None
    amount = get(event, "amount")
    if type(amount) is not int:
        return False
    return amount >= 10_000 if predicate == "big" else amount <= 100


def compute_feature(name: str, event: Mapping, history: Iterable[Mapping]) -> Any:
    feature = FEATURES.get(name)
    if feature is None:
        return None
    key = get(event, feature.key)
    if key is None:
        return None
    now = timestamp(event)
    candidates = []
    for past in history:
        if (past["type"] in feature.types
            and strict_eq(get(past, feature.key), key)
            and passes(past, feature.predicate)):
            elapsed = (now - timestamp(past)).total_seconds()
            if elapsed >= 0 and (feature.window is None or elapsed <= feature.window * 60):
                candidates.append(past)
    if feature.include_current and event["type"] in feature.types and passes(event, feature.predicate):
        candidates.append(event)
    if feature.mode == "count":
        return len(candidates)
    if feature.mode == "latest":
        return get(candidates[-1], feature.field) if candidates else None
    if feature.mode == "since":
        return int((now - timestamp(candidates[-1])).total_seconds() // 60) if candidates else None
    values = [get(e, feature.field) for e in candidates]
    values = [v for v in values if v is not None]
    if feature.mode == "distinct":
        return len({(json_type(v), v) for v in values})
    if feature.mode == "sum":
        return sum(v for v in values if type(v) is int)
    if feature.mode == "max":
        return max((v for v in values if type(v) is int), default=None)
    raise AssertionError(f"Unhandled feature mode: {feature.mode}")


def read_fact(name: str, event: Mapping, history: Iterable[Mapping],
              balances: Mapping[str, int], confirmed_fraud: set[str]) -> Any:
    """Use pre-event state. The history must be reusable across reads (e.g. list)."""
    if name.startswith("event."):
        path = name[6:]
        return get(event, path) if path in EVENT_FIELDS else None
    if name in FEATURES:
        return compute_feature(name, event, history)
    if name not in BUILTINS or event["type"] not in OUT:
        return None
    if name == "account.balance":
        return balances.get(get(event, "account_id"))
    if name == "txn.hour":
        return timestamp(event).hour
    if name == "txn.geo_is_home":
        geo = get(event, "geo")
        home = get(event, "customer.home_geo")
        return strict_eq(geo, home) if geo is not None and home is not None else None
    if name == "txn.amount_pct_of_monthly_avg":
        return event["amount"] * 100 // max(1, get(event, "customer.avg_monthly_out"))
    if event["type"] != "TRANSFER":
        return None
    if name == "counterparty.is_new":
        return get(event, "counterparty.first_seen") is None
    if name == "counterparty.first_seen_days":
        seen = get(event, "counterparty.first_seen")
        return (timestamp(event).date() - date.fromisoformat(seen)).days if seen is not None else None
    payee = get(event, PAYEE)
    if name == "counterparty.confirmed_fraud":
        return payee in confirmed_fraud
    if name == "counterparty.mins_since_beneficiary_add":
        customer = get(event, CUSTOMER)
        for past in reversed(list(history)):
            if (past["type"] == "BENEFICIARY_ADD"
                and strict_eq(get(past, CUSTOMER), customer)
                and strict_eq(get(past, "beneficiary.account_id"), payee)):
                return int((timestamp(event) - timestamp(past)).total_seconds() // 60)
    return None
