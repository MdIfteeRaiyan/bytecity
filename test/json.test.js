import test from "node:test";
import assert from "node:assert/strict";
import { parseJson, stringifyJson } from "../src/json.js";

test("integers parse to BigInt exactly, incl. >32-bit and beyond 2^53", () => {
  assert.equal(parseJson("4294967296"), 4294967296n); // 2^32
  assert.equal(parseJson("9007199254740991"), 9007199254740991n); // MAX_SAFE_INTEGER
  assert.equal(parseJson("9007199254740992"), 9007199254740992n); // 2^53
  assert.equal(parseJson("9007199254740993"), 9007199254740993n); // Number() would round to ...992
  assert.equal(parseJson("-9007199254740993"), -9007199254740993n);
  assert.equal(parseJson("123456789012345678901234567890"), 123456789012345678901234567890n);
});

test("non-integer tokens stay Number; booleans and strings untouched", () => {
  assert.equal(typeof parseJson("1.5"), "number");
  assert.equal(typeof parseJson("10.0"), "number"); // not an integer token
  assert.equal(typeof parseJson("1e3"), "number");
  assert.equal(parseJson("true"), true);
  assert.equal(parseJson('"7000"'), "7000");
});

test("nested values convert; keys and structure preserved", () => {
  const v = parseJson('{"a":[1,{"b":9007199254740993}],"c":null,"d":false}');
  assert.deepEqual(v, { a: [1n, { b: 9007199254740993n }], c: null, d: false });
});

test("wire output is a bare numeric token, byte exact", () => {
  const out = stringifyJson({ balance_after: 9007199254740993n, n: -5n, ok: true, s: "1" });
  assert.equal(out, '{"balance_after":9007199254740993,"n":-5,"ok":true,"s":"1"}');
  assert.deepEqual(parseJson(out), { balance_after: 9007199254740993n, n: -5n, ok: true, s: "1" });
});

test("overflow number tokens parse (they are valid JSON) and keep their source text", () => {
  const v = parseJson('{"a":1e400,"b":-1e999,"c":[1e400]}');
  assert.equal(v.a.source, "1e400");
  assert.equal(v.b.source, "-1e999");
  assert.equal(v.c[0].source, "1e400");
  assert.equal(stringifyJson(v), '{"a":1e400,"b":-1e999,"c":[1e400]}');
});

test("invalid JSON still throws", () => {
  for (const bad of ["{", "NaN", "Infinity", "[1,]", ""]) assert.throws(() => parseJson(bad), SyntaxError);
});
