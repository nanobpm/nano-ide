import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesSearchFilter, sortSearchRows, UnsupportedSearchSelectorError } from "./search-filter.ts";
import { incidentErrorType, paginateFiltered } from "./wasm-engine.ts";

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

test("sortSearchRows: ASC/DESC by one or more fields, absent values smallest, stable (#636, #797)", () => {
  const rows = [{ k: "2", n: 1 }, { k: "10", n: 2 }, { k: "1" }, { k: "2", n: 0 }];
  // `k` is plain text (not a key, not a date-time): ordered lexically, as the engine does.
  assert.deepEqual(sortSearchRows(rows, [{ field: "k" }]).map((r) => r.k), ["1", "10", "2", "2"]);
  assert.deepEqual(
    sortSearchRows(rows, [{ field: "n", order: "DESC" }]).map((r) => r.k),
    ["10", "2", "2", "1"],
  );
  assert.deepEqual(sortSearchRows(rows, [{ field: "n" }]).map((r) => r.n), [undefined, 0, 1, 2]);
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

test("negative operators never match an absent field (engine parity, #636)", () => {
  // `row` has no `worker`: `$neq`/`$notIn` must not select it (an unassigned job is not "not alice").
  assert.ok(!matchesSearchFilter(row, { worker: { $neq: "alice" } }));
  assert.ok(!matchesSearchFilter(row, { worker: { $notIn: ["alice"] } }));
  assert.ok(matchesSearchFilter({ ...row, worker: "bob" }, { worker: { $neq: "alice", $notIn: ["alice"] } }));
  assert.ok(!matchesSearchFilter({ ...row, worker: null }, { worker: { $neq: "alice" } }));
});

test("an explicit null selector matches rows where the field is absent (#636)", () => {
  assert.ok(!matchesSearchFilter(row, { deadline: null }), "a job WITH a deadline is not selected");
  const { deadline: _omit, ...noDeadline } = row;
  assert.ok(matchesSearchFilter(noDeadline, { deadline: null }));
  assert.ok(matchesSearchFilter({ ...row, deadline: null }, { deadline: null }));
});

test("sort/range use field semantics: text lexical, keys lossless, date-times chronological (#636)", () => {
  // Text: job types "10" < "2" as text.
  const types = [{ type: "2" }, { type: "10" }];
  assert.deepEqual(sortSearchRows(types, [{ field: "type" }]).map((r) => r.type), ["10", "2"]);
  assert.ok(!matchesSearchFilter({ type: "10" }, { type: { $gt: "2" } }));
  // Keys above 2^53 stay distinct and ordered.
  const keys = [{ jobKey: "9007199254740993" }, { jobKey: "9007199254740992" }, { jobKey: "100" }];
  assert.deepEqual(
    sortSearchRows(keys, [{ field: "jobKey" }]).map((r) => r.jobKey),
    ["100", "9007199254740992", "9007199254740993"],
  );
  assert.ok(matchesSearchFilter({ jobKey: "9007199254740993" }, { jobKey: { $gt: "9007199254740992" } }));
  // Date-times honour offsets: 01:00+02:00 (23:00Z prev day) is BEFORE 00:30Z.
  const times = [{ deadline: "2026-01-02T00:30:00Z" }, { deadline: "2026-01-02T01:00:00+02:00" }];
  assert.deepEqual(
    sortSearchRows(times, [{ field: "deadline" }]).map((r) => r.deadline),
    ["2026-01-02T01:00:00+02:00", "2026-01-02T00:30:00Z"],
  );
  assert.ok(matchesSearchFilter(times[1] ?? {}, { deadline: { $lt: "2026-01-02T00:00:00Z" } }));
  // Integers stay numeric.
  assert.ok(matchesSearchFilter({ retries: 10 }, { retries: { $gt: 2 } }));
});

test("a selector or sort field outside the row schema fails loudly, never matches nothing (#636)", () => {
  const schema = { operation: "searchJobs", fields: new Set(["type"]) };
  assert.throws(() => matchesSearchFilter(row, { kind: "BPMN_ELEMENT" }, schema), UnsupportedSearchSelectorError);
  assert.throws(() => matchesSearchFilter(row, { $or: [{ kind: "X" }] }, schema), UnsupportedSearchSelectorError);
  assert.throws(() => sortSearchRows([row], [{ field: "creationTime" }], schema), UnsupportedSearchSelectorError);
  assert.ok(matchesSearchFilter(row, { type: "work" }, schema));
});

test("equality on date-time and key fields compares values, not spellings (engine parity, #636)", () => {
  const row = { deadline: "2026-01-02T00:00:00Z", jobKey: "007" };
  for (const same of ["2026-01-02T00:00:00.000Z", "2026-01-02T01:00:00+01:00"]) {
    assert.ok(matchesSearchFilter(row, { deadline: same }), `bare ${same}`);
    assert.ok(matchesSearchFilter(row, { deadline: { $eq: same } }), `$eq ${same}`);
    assert.ok(matchesSearchFilter(row, { deadline: { $in: [same] } }), `$in ${same}`);
    assert.ok(!matchesSearchFilter(row, { deadline: { $neq: same } }), `$neq ${same}`);
    assert.ok(!matchesSearchFilter(row, { deadline: { $notIn: [same] } }), `$notIn ${same}`);
  }
  assert.ok(matchesSearchFilter(row, { jobKey: "7" }));
  assert.ok(!matchesSearchFilter(row, { deadline: "2026-01-02T00:00:01Z" }));
});

test("$like `?` matches one Unicode character, including non-BMP (engine parity, #636)", () => {
  assert.ok(matchesSearchFilter({ type: "😀" }, { type: { $like: "?" } }));
  assert.ok(matchesSearchFilter({ type: "a😀b" }, { type: { $like: "a?b" } }));
  assert.ok(!matchesSearchFilter({ type: "😀😀" }, { type: { $like: "?" } }));
});

test("snapshot incident kinds map to the generated errorType taxonomy (engine parity, #636)", () => {
  assert.equal(incidentErrorType("jobNoRetries"), "JOB_NO_RETRIES");
  assert.equal(incidentErrorType("noMatchingSequenceFlow"), "CONDITION_ERROR");
  assert.equal(incidentErrorType("unhandledError"), "UNHANDLED_ERROR_EVENT");
  assert.equal(incidentErrorType("ioMapping"), "IO_MAPPING_ERROR");
  assert.equal(incidentErrorType("variablesLost"), "UNKNOWN");
  assert.equal(incidentErrorType("somethingNew"), "UNKNOWN");
  assert.equal(incidentErrorType("toString"), "UNKNOWN");
});
