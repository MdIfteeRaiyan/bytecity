import unittest
from datetime import datetime, timedelta
from nightwatch.features import FEATURES, compute_feature, read_fact
from nightwatch.conditions import eval_leaf, evaluate, referenced_facts


def event(t, minute, **fields):
    ts = datetime.fromisoformat("2026-12-10T23:00:00+06:00") + timedelta(minutes=minute)
    return dict(type=t, ts=ts.isoformat(), **fields)


class TestCore(unittest.TestCase):
    def test_registry(self):
        self.assertEqual(len(FEATURES), 49)

    def test_inclusive_current_and_boundary(self):
        current = event("TRANSFER", 30, account_id="A", amount=40)
        history = [event("TRANSFER", 0, account_id="A", amount=10),
                   event("TRANSFER", -1, account_id="A", amount=20),
                   event("TRANSFER", 20, account_id="B", amount=99)]
        self.assertEqual(compute_feature("f.out_sum_30m", current, history), 10)
        self.assertEqual(compute_feature("f.out_sum_30m_inc", current, history), 50)
        self.assertEqual(compute_feature("f.out_count_30m", current, history), 1)
        self.assertIsNone(compute_feature("f.card_30m", current, history))
        self.assertIsNone(compute_feature("f.out_count_999m", current, history))

    def test_payee_distinct(self):
        current = event("TRANSFER", 30, account_id="A", counterparty={"account_id": "X"})
        history = [event("TRANSFER", 10, account_id="B", counterparty={"account_id": "X"}),
                   event("TRANSFER", 11, account_id="B", counterparty={"account_id": "X"})]
        self.assertEqual(compute_feature("f.cp_senders_30m", current, history), 2)
        self.assertEqual(compute_feature("f.payers_60m", current, history), 1)

    def test_latest_missing_does_not_backtrack(self):
        current = event("TRANSFER", 30, account_id="A")
        history = [event("TRANSFER", 1, account_id="A", memo="hello"),
                   event("TRANSFER", 2, account_id="A")]
        self.assertIsNone(compute_feature("f.last_memo", current, history))

    def test_practice_facts(self):
        import json
        from pathlib import Path
        if not Path("problem_set/Night_Watch_Night_0.json").exists():
            self.skipTest("Extract the official contest pack locally to run this test")
        with open("problem_set/Night_Watch_Night_0.json") as f:
            deliveries = json.load(f)["deliveries"]
        history = [x["event"] for x in deliveries[:5]]
        e = deliveries[5]["event"]
        actual = {k: read_fact(k, e, history, {"A-113": 80000}, set())
                  for k in deliveries[5]["body"]["facts"]}
        self.assertEqual(actual, deliveries[5]["body"]["facts"])

    def test_day_and_integer(self):
        e = event("TRANSFER", 61, account_id="A", amount=2**40,
                  customer={"avg_monthly_out": 0, "id": "C"},
                  counterparty={"account_id": "X", "first_seen": "2026-12-10"})
        self.assertEqual(read_fact("txn.hour", e, [], {}, set()), 0)
        self.assertEqual(read_fact("counterparty.first_seen_days", e, [], {}, set()), 1)
        self.assertEqual(read_fact("txn.amount_pct_of_monthly_avg", e, [], {}, set()), 2**40*100)

    def test_operators(self):
        for op in ("eq", "neq", "in", "not_in", "gt", "contains_any"):
            self.assertFalse(eval_leaf(None, op, []))
        self.assertFalse(eval_leaf(True, "eq", 1))
        self.assertFalse(eval_leaf(True, "neq", 1))
        self.assertTrue(eval_leaf(True, "not_in", [1]))
        self.assertTrue(eval_leaf("CAFÉ", "contains_any", ["cafe\u0301"]))
        self.assertTrue(eval_leaf("", "contains_any", [""]))
        self.assertFalse(eval_leaf("x", "contains_any", []))
        self.assertTrue(eval_leaf(None, "is_missing"))
        self.assertTrue(evaluate({"not": {"fact": "missing", "op": "eq", "value": 1}}, lambda _: None))
        self.assertTrue(evaluate({"all": []}, lambda _: None))
        self.assertFalse(evaluate({"any": []}, lambda _: None))
        self.assertEqual(referenced_facts({"all": [{"fact": "x"}, {"not": {"fact": "y"}}]}), {"x", "y"})

if __name__ == "__main__":
    unittest.main()
