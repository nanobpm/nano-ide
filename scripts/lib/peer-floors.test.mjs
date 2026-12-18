import assert from "node:assert/strict";
import { test } from "node:test";
import { applyToLockfile, applyToManifest, planPeerFloors } from "./peer-floors.mjs";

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

test("the repo's own intra-repo peer floors track their siblings", async () => {
	const { readdirSync, readFileSync, existsSync } = await import("node:fs");
	const { join, dirname } = await import("node:path");
	const { fileURLToPath } = await import("node:url");
	const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const workspaces = readdirSync(join(root, "packages"))
		.filter((d) => existsSync(join(root, "packages", d, "package.json")))
		.map((d) => ({ dir: `packages/${d}`, manifest: JSON.parse(readFileSync(join(root, "packages", d, "package.json"), "utf8")) }));
	assert.deepEqual(planPeerFloors(workspaces), { drift: [], unsupported: [] });
});
