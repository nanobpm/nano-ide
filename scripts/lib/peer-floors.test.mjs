import assert from "node:assert/strict";
import { test } from "node:test";
import { applyToLockfile, applyToManifest, lockfileDrift, planPeerFloors } from "./peer-floors.mjs";

const urban = (version) => ({ dir: "packages/urban", manifest: { name: "@nanobpm/urban", version } });
const testkit = (peers) => ({
	dir: "packages/urban-testkit",
	manifest: { name: "@nanobpm/urban-testkit", version: "1.0.0", peerDependencies: peers },
});

test("a peer floor lagging the sibling's version is drift", () => {
	const { drift, unsupported } = planPeerFloors([urban("0.103.0"), testkit({ "@nanobpm/urban": "^0.102.2" })]);
	assert.deepEqual(unsupported, []);
	assert.deepEqual(drift, [
		{ dir: "packages/urban-testkit", name: "@nanobpm/urban-testkit", dep: "@nanobpm/urban", from: "^0.102.2", to: "^0.103.0" },
	]);
});

test("a peer floor at the sibling's version is clean", () => {
	assert.deepEqual(planPeerFloors([urban("0.102.2"), testkit({ "@nanobpm/urban": "^0.102.2" })]).drift, []);
});

test("external peers are ignored and the range operator is preserved", () => {
	const { drift } = planPeerFloors([
		urban("2.0.0"),
		testkit({ openai: "^4.0.0", "@nanobpm/urban": "~1.0.0" }),
	]);
	assert.deepEqual(drift.map((d) => d.to), ["~2.0.0"]);
	assert.deepEqual(planPeerFloors([urban("2.0.0"), testkit({ "@nanobpm/urban": ">=1.0.0" })]).drift[0].to, ">=2.0.0");
	assert.deepEqual(planPeerFloors([urban("2.0.0"), testkit({ "@nanobpm/urban": "1.0.0" })]).drift[0].to, "2.0.0");
});

test("a non-derivable intra-repo range is reported, not skipped", () => {
	const { drift, unsupported } = planPeerFloors([urban("1.0.0"), testkit({ "@nanobpm/urban": "*" })]);
	assert.deepEqual(drift, []);
	assert.deepEqual(unsupported, [{ dir: "packages/urban-testkit", dep: "@nanobpm/urban", range: "*" }]);
});

test("apply rewrites the manifest and the lockfile mirror", () => {
	const tk = testkit({ "@nanobpm/urban": "^0.1.0", openai: "^4.0.0" });
	const { drift } = planPeerFloors([urban("0.2.0"), tk]);
	assert.equal(applyToManifest("packages/urban-testkit", tk.manifest, drift), true);
	assert.deepEqual(tk.manifest.peerDependencies, { "@nanobpm/urban": "^0.2.0", openai: "^4.0.0" });
	assert.equal(applyToManifest("packages/urban", urban("0.2.0").manifest, drift), false);

	const lock = { packages: { "packages/urban-testkit": { peerDependencies: { "@nanobpm/urban": "^0.1.0" } } } };
	assert.equal(applyToLockfile(lock, drift), true);
	assert.equal(lock.packages["packages/urban-testkit"].peerDependencies["@nanobpm/urban"], "^0.2.0");
	assert.equal(applyToLockfile(lock, drift), false);
});

test("lockfile-only drift (manifest already derived) is detected and repaired", () => {
	const { drift, targets } = planPeerFloors([urban("0.2.0"), testkit({ "@nanobpm/urban": "^0.2.0" })]);
	assert.deepEqual(drift, []);
	assert.deepEqual(targets, [{ dir: "packages/urban-testkit", dep: "@nanobpm/urban", to: "^0.2.0" }]);
	const lock = { packages: { "packages/urban-testkit": { peerDependencies: { "@nanobpm/urban": "^0.1.0" } } } };
	assert.deepEqual(lockfileDrift(lock, targets), [
		{ dir: "packages/urban-testkit", dep: "@nanobpm/urban", from: "^0.1.0", to: "^0.2.0" },
	]);
	assert.equal(applyToLockfile(lock, targets), true);
	assert.deepEqual(lockfileDrift(lock, targets), []);
});

test("a peer missing from the lockfile mirror (key or whole map) is drift and is repaired", () => {
	const { targets } = planPeerFloors([urban("0.2.0"), testkit({ "@nanobpm/urban": "^0.2.0" })]);
	for (const entry of [{ peerDependencies: { openai: "^4.0.0" } }, {}]) {
		const lock = { packages: { "packages/urban-testkit": entry } };
		assert.deepEqual(lockfileDrift(lock, targets), [
			{ dir: "packages/urban-testkit", dep: "@nanobpm/urban", from: undefined, to: "^0.2.0" },
		]);
		assert.equal(applyToLockfile(lock, targets), true);
		assert.equal(lock.packages["packages/urban-testkit"].peerDependencies["@nanobpm/urban"], "^0.2.0");
		assert.deepEqual(lockfileDrift(lock, targets), []);
	}
});

test("a workspace missing from the lockfile entirely fails explicitly", () => {
	const { targets } = planPeerFloors([urban("0.2.0"), testkit({ "@nanobpm/urban": "^0.2.0" })]);
	for (const lock of [{ packages: {} }, {}]) {
		assert.throws(() => lockfileDrift(lock, targets), /packages\/urban-testkit.*missing from package-lock\.json/);
		assert.throws(() => applyToLockfile(lock, targets), /packages\/urban-testkit.*missing from package-lock\.json/);
	}
});

test("the repo's own intra-repo peer floors track their siblings", async () => {
	const { readdirSync, readFileSync, existsSync } = await import("node:fs");
	const { join, dirname } = await import("node:path");
	const { fileURLToPath } = await import("node:url");
	const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const workspaces = readdirSync(join(root, "packages"))
		.filter((d) => existsSync(join(root, "packages", d, "package.json")))
		.map((d) => ({ dir: `packages/${d}`, manifest: JSON.parse(readFileSync(join(root, "packages", d, "package.json"), "utf8")) }));
	const { drift, unsupported, targets } = planPeerFloors(workspaces);
	assert.deepEqual({ drift, unsupported }, { drift: [], unsupported: [] });
	const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
	assert.deepEqual(lockfileDrift(lock, targets), []);
});

test("release-please bumps peer dependents, so an Urban-only release also releases urban-testkit", async () => {
	const { readFileSync } = await import("node:fs");
	const { join, dirname } = await import("node:path");
	const { fileURLToPath } = await import("node:url");
	const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const config = JSON.parse(readFileSync(join(root, "release-please-config.json"), "utf8"));
	const plugin = config.plugins.find((p) => p === "node-workspace" || p?.type === "node-workspace");
	// Without updatePeerDependencies the sync step rewrites the peer range but the dependent
	// keeps its version, so scripts/publish.mjs skips it and npm keeps the stale floor.
	assert.equal(plugin?.updatePeerDependencies, true);
});
