import assert from "node:assert/strict";
import { test } from "node:test";
import { isOwnedTrackingIssue, upsertTrackingIssue } from "./tracking-issue.mjs";

const MARKER = "<!-- publish-drift-guard -->";
const opts = { marker: MARKER, label: "publish-drift", title: "t", body: `${MARKER}\nnew body` };

/** Fake gh: answers `issue list` with `issues` (ignoring filters, like a loose search would). */
function fakeGh(issues) {
	const calls = [];
	const gh = (args) => {
		calls.push(args);
		if (args[0] === "issue" && args[1] === "list") return JSON.stringify(issues);
		if (args[0] === "issue" && args[1] === "create") return "https://github.com/o/r/issues/999";
		return "";
	};
	return { gh, calls };
}

test("a human issue mentioning publish/drift/guard returned first is NOT edited; a new issue is created", () => {
	const human = {
		number: 303,
		author: { login: "someone" },
		body: "Epic: publish drift guard context contract <!-- publish-drift-guard -->",
	};
	const { gh, calls } = fakeGh([human]);
	const r = upsertTrackingIssue(gh, opts);
	assert.equal(r.action, "created");
	assert.ok(!calls.some((c) => c[1] === "edit"), "must never edit an issue it does not own");
	const create = calls.find((c) => c[0] === "issue" && c[1] === "create");
	assert.ok(create.includes("--label") && create.includes("publish-drift"));
	assert.ok(calls.some((c) => c[0] === "label" && c[1] === "create"));
	assert.ok(!calls.flat().includes("--search"), "identity must not come from full-text search");
});

test("a human-authored issue that starts with the marker is still not edited", () => {
	const { gh, calls } = fakeGh([{ number: 5, author: { login: "someone" }, body: `${MARKER}\nx` }]);
	assert.equal(upsertTrackingIssue(gh, opts).action, "created");
	assert.ok(!calls.some((c) => c[1] === "edit"));
});

test("an existing bot-authored issue starting with the marker is updated in place", () => {
	const { gh, calls } = fakeGh([
		{ number: 1, author: { login: "someone" }, body: "publish drift" },
		{ number: 42, author: { login: "app/github-actions" }, body: `${MARKER}\nold` },
	]);
	assert.deepEqual(upsertTrackingIssue(gh, opts), { action: "updated", number: 42 });
	const edit = calls.find((c) => c[1] === "edit");
	assert.deepEqual(edit, ["issue", "edit", "42", "--body", opts.body]);
	assert.ok(!calls.some((c) => c[0] === "issue" && c[1] === "create"));
});

test("bot issue whose body merely contains the marker (not at start) is not owned", () => {
	assert.equal(
		isOwnedTrackingIssue({ author: { login: "github-actions[bot]" }, body: `hi ${MARKER}` }, { marker: MARKER }),
		false,
	);
});

test("a gh list failure falls back to create, never edit", () => {
	const calls = [];
	const r = upsertTrackingIssue((a) => (calls.push(a), a[1] === "list" ? null : "u"), opts);
	assert.equal(r.action, "created");
	assert.ok(!calls.some((c) => c[1] === "edit"));
});

test("defect-class guard: no script in scripts/ or .github/ finds issues by --search", async () => {
	const { readdirSync, readFileSync, statSync } = await import("node:fs");
	const { join } = await import("node:path");
	const root = new URL("../../", import.meta.url).pathname;
	const offenders = [];
	const walk = (d) => {
		for (const n of readdirSync(d)) {
			const p = join(d, n);
			if (n === "node_modules") continue;
			if (statSync(p).isDirectory()) walk(p);
			else if (/\.(mjs|js|ts|ya?ml|sh)$/.test(n) && !n.endsWith(".test.mjs")) {
				const s = readFileSync(p, "utf8");
				if (/issue[",\s]+list/.test(s) && s.includes("--search")) offenders.push(p);
			}
		}
	};
	walk(join(root, "scripts"));
	walk(join(root, ".github"));
	assert.deepEqual(offenders, []);
});
