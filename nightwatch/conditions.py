"""Pure typed conditions; never evaluate downloaded/generated executable code."""
import unicodedata
from .features import strict_eq


def eval_leaf(fact, op, value=None):
    if op == "is_missing":
        return fact is None
    if fact is None:
        return False
    if op in {"eq", "neq"}:
        return type(fact) is type(value) and (strict_eq(fact, value) if op == "eq" else not strict_eq(fact, value))
    if op in {"gt", "gte", "lt", "lte"}:
        if type(fact) is not int or type(value) is not int:
            return False
        return {"gt": fact > value, "gte": fact >= value, "lt": fact < value, "lte": fact <= value}[op]
    if op in {"in", "not_in"}:
        if type(value) is not list or type(fact) not in {str, int, bool}:
            return False
        contains = any(strict_eq(fact, item) for item in value)
        return contains if op == "in" else not contains
    if op == "contains_any":
        if type(fact) is not str or type(value) is not list or not all(type(x) is str for x in value):
            return False
        normalize = lambda s: unicodedata.normalize("NFC", s).lower()
        return any(normalize(x) in normalize(fact) for x in value)
    return False


def evaluate(condition, read):
    if "all" in condition:
        return all(evaluate(c, read) for c in condition["all"])
    if "any" in condition:
        return any(evaluate(c, read) for c in condition["any"])
    if "not" in condition:
        return not evaluate(condition["not"], read)
    return eval_leaf(read(condition["fact"]), condition["op"], condition.get("value"))


def referenced_facts(condition):
    if "fact" in condition:
        return {condition["fact"]}
    if "not" in condition:
        return referenced_facts(condition["not"])
    return set().union(*(referenced_facts(c) for c in condition.get("all", condition.get("any", []))))
