import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesSearchFilter, sortSearchRows } from "./search-filter.ts";
import { paginateFiltered } from "./wasm-engine.ts";

const row = { jobKey: "10", type: "work", state: "CREATED", retries: 3, deadline: "2026-01-02T00:00:00Z" };

test("matchesSearchFilter: bare values and every advanced operator of the generated grammar (#636)", () => {
  assert.ok(matchesSearchFilter(row, undefined));
  assert.ok(matchesSearchFilter(row, { type: "work", jobKey: 10 }), "keys compare by string form");
  assert.ok(!matchesSearchFilter(row, { type: "other" }));
  assert.ok(matchesSearchFilter(row, { state: { $eq: "CREATED" }, type: { $neq: "x" } }));
  assert.ok(matchesSearchFilter(row, { state: { $in: ["FAILED", "CREATED"] }, type: { $notIn: ["x"] } }));
  assert.ok(!matchesSearchFilter(row, { state: { $notIn: ["CREATED"] } }));
  assert.ok(matchesSearchFilter(row, { worker: { $exists: false }, type: { $exists: true } }));
  assert.ok(!matchesSearchFilter(row, { worker: "w" }), "an absent field never equals a value");
  assert.ok(matchesSearchFilter(row, { type: { $like: "w?r*" } }));
  assert.ok(!matchesSearchFilter(row, { type: { $like: "x*" } }));
  assert.ok(matchesSearchFilter(row, { retries: { $gt: 2, $lte: 3 }, deadline: { $gte: "2026-01-01T00:00:00Z" } }));
  assert.ok(!matchesSearchFilter(row, { retries: { $lt: 3 } }));
  assert.ok(matchesSearchFilter(row, { $or: [{ type: "x" }, { state: "CREATED" }] }));
  assert.ok(!matchesSearchFilter(row, { type: "work", $or: [{ state: "FAILED" }] }), "fields AND any $or group");
  assert.throws(() => matchesSearchFilter(row, { type: { $regex: "w" } }), /unsupported operator/);
});

test("sortSearchRows: ASC/DESC by one or more fields, absent values last, stable (#636)", () => {
  const rows = [{ k: "2", n: 1 }, { k: "10", n: 2 }, { k: "1" }, { k: "2", n: 0 }];
  assert.deepEqual(sortSearchRows(rows, [{ field: "k" }]).map((r) => r.k), ["1", "2", "2", "10"]);
  assert.deepEqual(
    sortSearchRows(rows, [{ field: "n", order: "DESC" }]).map((r) => r.k),
    ["10", "2", "2", "1"],
  );
  assert.deepEqual(sortSearchRows(rows, undefined), rows);
});

test("paginateFiltered issues offset cursors so a client-side page walks with paginate() (#636)", () => {
  const items = ["a", "b", "c", "d", "e"];
  const first = paginateFiltered(items, { limit: 2 });
  assert.deepEqual(first.items, ["a", "b"]);
  assert.equal(first.page.startCursor, null);
  const second = paginateFiltered(items, { limit: 2, after: first.page.endCursor });
  assert.deepEqual(second.items, ["c", "d"]);
  const last = paginateFiltered(items, { limit: 2, after: second.page.endCursor });
  assert.deepEqual(last.items, ["e"]);
  assert.equal(last.page.endCursor, null, "the final page has no next cursor");
  assert.deepEqual(paginateFiltered(items, { limit: 2, before: last.page.startCursor }).items, ["c", "d"]);
  assert.throws(() => paginateFiltered(items, { after: "engine-cursor" }), /cursor paging/);
});
