import test from "node:test";
import assert from "node:assert/strict";
import { filterEven } from "./sample.js";

test("filterEven keeps only even numbers", () => {
  assert.deepEqual(filterEven([1, 2, 3, 4, 5, 6]), [2, 4, 6]);
});

test("filterEven handles no evens", () => {
  assert.deepEqual(filterEven([1, 3, 5]), []);
});

test("filterEven handles empty input", () => {
  assert.deepEqual(filterEven([]), []);
});
