import { test } from "node:test";
import assert from "node:assert/strict";
import { quote } from "../lib/tariffs.ts";
const rates = [
  { minutes: 15, cents: 500 },
  { minutes: 20, cents: 700 },
  { minutes: 30, cents: 1000 },
  { minutes: 60, cents: 1800 },
];
for (const [m, b] of [
  [0, 15],
  [15, 15],
  [20, 15],
  [21, 20],
  [25, 20],
  [26, 30],
  [50, 60],
  [60, 60],
  [65, 60],
  [66, 75],
  [100, 120],
  [125, 120],
  [126, 135],
])
  test(`${m} min => ${b}`, () => assert.equal(quote(m, rates, 5).billed, b));
test("no cap", () => assert.equal(quote(240, rates, 0).cents, 7200));
test("duplicate interval", () =>
  assert.throws(() => quote(10, [rates[0], rates[0]], 5)));
