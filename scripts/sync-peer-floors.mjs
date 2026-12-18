#!/usr/bin/env node
// Keep intra-repo peerDependencies ranges at the sibling's version (issue #586).
// See scripts/lib/peer-floors.mjs for why release-please alone cannot do this.
//
// Usage:
//   node scripts/sync-peer-floors.mjs          # check: exit 1 on drift (CI guard)
//   node scripts/sync-peer-floors.mjs --write  # rewrite package.json + package-lock.json
//
// --write runs in .github/workflows/release-please.yml on the release PR branch,
// right after release-please bumps the sibling's version.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyToLockfile, applyToManifest, lockfileDrift, planPeerFloors } from "./lib/peer-floors.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const write = process.argv.includes("--write");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

const workspaces = readdirSync(join(repoRoot, "packages"), { withFileTypes: true })
	.filter((e) => e.isDirectory() && existsSync(join(repoRoot, "packages", e.name, "package.json")))
	.map((e) => {
		const dir = `packages/${e.name}`;
		return { dir, manifest: readJson(join(repoRoot, dir, "package.json")) };
	});

const { drift, unsupported, targets } = planPeerFloors(workspaces);
const lockPath = join(repoRoot, "package-lock.json");
const lock = readJson(lockPath);
const lockDrift = lockfileDrift(lock, targets);

for (const u of unsupported) {
	console.error(
		`::error::${u.dir}: intra-repo peer "${u.dep}": "${u.range}" is not a simple <^|~|>=>MAJOR.MINOR.PATCH range, ` +
			"so its floor cannot be derived from the sibling's version. Use e.g. \"^<version>\".",
	);
}

if (write) {
	for (const { dir, manifest } of workspaces) {
		if (applyToManifest(dir, manifest, drift)) writeJson(join(repoRoot, dir, "package.json"), manifest);
	}
	if (applyToLockfile(lock, targets)) writeJson(lockPath, lock);
	for (const d of drift) console.log(`sync:peer-floors — ${d.dir}: ${d.dep} ${d.from} -> ${d.to}`);
	for (const d of lockDrift) console.log(`sync:peer-floors — package-lock.json ${d.dir}: ${d.dep} ${d.from ?? "(missing)"} -> ${d.to}`);
	if (drift.length === 0 && lockDrift.length === 0) console.log("sync:peer-floors — nothing to update.");
	process.exit(unsupported.length > 0 ? 1 : 0);
}

for (const d of drift) {
	console.error(
		`::error::${d.dir}: peerDependencies["${d.dep}"] is "${d.from}" but the sibling is at ${d.to.replace(/^\D+/, "")}; ` +
			`expected "${d.to}". Run \`npm run sync:peer-floors\`.`,
	);
}
for (const d of lockDrift) {
	console.error(
		`::error::package-lock.json packages["${d.dir}"].peerDependencies["${d.dep}"] is ${d.from === undefined ? "missing" : `"${d.from}"`}; ` +
			`expected "${d.to}". Run \`npm run sync:peer-floors\`.`,
	);
}
if (drift.length > 0 || lockDrift.length > 0 || unsupported.length > 0) process.exit(1);
console.log("check:peer-floors — every intra-repo peerDependencies range tracks its sibling's version. ✅");
