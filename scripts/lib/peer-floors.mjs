// Intra-repo peerDependencies floors, derived from the sibling's own version (issue #586).
//
// release-please's `node-workspace` plugin bumps intra-repo `dependencies` and
// `devDependencies` ranges when it cuts a release, but NOT `peerDependencies`.
// A package that peers on a sibling (e.g. @nanobpm/urban-testkit -> @nanobpm/urban)
// therefore drifts behind the sibling's released version — and for a 0.x sibling a
// caret range (`^0.100.0` = `<0.101.0`) stops admitting the sibling's current
// release entirely after its next minor.
//
// The single source of truth is the sibling's `version` field. Every intra-repo
// peer range must be `<operator><sibling version>`; this module computes the
// mismatches (for the CI guard) and rewrites them (for the release-PR step in
// .github/workflows/release-please.yml, which runs right after release-please bumps
// the sibling's version). The operator already written (`^`, `~`, `>=` or none) is
// preserved; a range that is not a simple `<op>MAJOR.MINOR.PATCH` is reported as
// unsupported rather than silently skipped.

const SIMPLE_RANGE = /^(\^|~|>=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/**
 * @param {Array<{dir: string, manifest: {name?: string, version?: string, peerDependencies?: Record<string, string>}}>} workspaces
 * @returns {{ drift: Array<{dir: string, name: string, dep: string, from: string, to: string}>, unsupported: Array<{dir: string, dep: string, range: string}>, targets: Array<{dir: string, dep: string, to: string}> }}
 */
export function planPeerFloors(workspaces) {
	const versions = new Map();
	for (const { manifest } of workspaces) {
		if (manifest.name && manifest.version) versions.set(manifest.name, manifest.version);
	}
	const drift = [];
	const unsupported = [];
	const targets = [];
	for (const { dir, manifest } of workspaces) {
		for (const [dep, range] of Object.entries(manifest.peerDependencies ?? {})) {
			const version = versions.get(dep);
			if (version === undefined) continue; // external peer — not ours to derive
			const m = SIMPLE_RANGE.exec(range);
			if (!m) {
				unsupported.push({ dir, dep, range });
				continue;
			}
			const to = `${m[1] ?? ""}${version}`;
			targets.push({ dir, dep, to });
			if (to !== range) drift.push({ dir, name: manifest.name ?? dir, dep, from: range, to });
		}
	}
	return { drift, unsupported, targets };
}

/**
 * Apply drift entries to a workspace manifest object (mutates; returns whether it changed).
 * @param {string} dir
 * @param {{peerDependencies?: Record<string, string>}} manifest
 * @param {Array<{dir: string, dep: string, to: string}>} drift
 */
export function applyToManifest(dir, manifest, drift) {
	let changed = false;
	for (const d of drift) {
		if (d.dir !== dir || !manifest.peerDependencies || !(d.dep in manifest.peerDependencies)) continue;
		manifest.peerDependencies[d.dep] = d.to;
		changed = true;
	}
	return changed;
}

/**
 * Lockfile mirror entries (`packages["<dir>"].peerDependencies`) that differ from the
 * derived targets. Checked independently of the manifests: a manifest can already be
 * derived while its lockfile mirror is stale.
 * @param {{packages?: Record<string, {peerDependencies?: Record<string, string>}>}} lock
 * @param {Array<{dir: string, dep: string, to: string}>} targets
 */
export function lockfileDrift(lock, targets) {
	const out = [];
	for (const t of targets) {
		const from = lockEntry(lock, t.dir).peerDependencies?.[t.dep];
		if (from !== t.to) out.push({ dir: t.dir, dep: t.dep, from, to: t.to });
	}
	return out;
}

/**
 * The lockfile entry for a workspace dir. Fails closed: a workspace that declares an
 * intra-repo peer but has no lockfile entry means the lockfile is out of sync with the
 * workspaces (re-run `npm install`), which this script must not paper over.
 * @param {{packages?: Record<string, {peerDependencies?: Record<string, string>}>}} lock
 * @param {string} dir
 */
function lockEntry(lock, dir) {
	const entry = lock.packages?.[dir];
	if (!entry) throw new Error(`peer-floors: workspace "${dir}" is missing from package-lock.json; run npm install`);
	return entry;
}

/**
 * Bring the root package-lock.json mirror of each workspace's peerDependencies to the
 * derived targets (pass `targets`, not only manifest drift, so lockfile-only drift is
 * repaired too). Mutates; returns whether it changed.
 * @param {{packages?: Record<string, {peerDependencies?: Record<string, string>}>}} lock
 * @param {Array<{dir: string, dep: string, to: string}>} targets
 */
export function applyToLockfile(lock, targets) {
	let changed = false;
	for (const d of targets) {
		const entry = lockEntry(lock, d.dir);
		entry.peerDependencies ??= {};
		if (entry.peerDependencies[d.dep] === d.to) continue;
		entry.peerDependencies[d.dep] = d.to;
		changed = true;
	}
	return changed;
}
