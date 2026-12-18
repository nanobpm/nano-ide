// canonical-path — resolve every symlink along a path that may not (fully) exist yet. Shared by the
// node and deno host adapters' `HostContext.realPath`, so both canonicalize identically.

import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

/** Bound on symlink hops (matches the usual ELOOP limit). */
const MAX_HOPS = 40;

function components(p: string): string[] {
  // Split on the platform separator only: on POSIX a backslash is an ordinary filename character.
  return p.split(sep === "\\" ? /[/\\]+/ : /\/+/).filter((c) => c !== "" && c !== ".");
}

/**
 * Walk `parts` from the canonical directory `base` in FILESYSTEM order: each component is looked
 * up against the already-resolved prefix, symlinks are followed where they occur (their targets
 * walked the same way), and `..` steps up from the RESOLVED directory — never collapsed lexically
 * before a preceding symlink is followed (which would let `dir/../x` with `dir -> /elsewhere/sub`
 * appear to stay put while the OS opens `/elsewhere/x`). Missing components are appended verbatim.
 */
async function walk(base: string, parts: string[], hops: { n: number }): Promise<string> {
  let cur = base;
  for (const part of parts) {
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    let isLink = false;
    try {
      isLink = (await lstat(next)).isSymbolicLink();
    } catch {
      isLink = false; // missing: appended verbatim
    }
    if (!isLink) {
      cur = next;
      continue;
    }
    hops.n += 1;
    if (hops.n > MAX_HOPS) throw new Error(`too many symlink hops resolving "${next}"`);
    const target = await readlink(next);
    cur = isAbsolute(target)
      ? await walk(parse(target).root, components(target.slice(parse(target).root.length)), hops)
      : await walk(cur, components(target), hops);
  }
  return cur;
}

/**
 * Canonicalize absolute `p`: an existing path is `realpath`ed; otherwise its components are walked
 * in filesystem order (see {@link walk}), so a DANGLING symlink is followed to where opening or
 * creating through it would actually write.
 */
export async function canonicalPath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    // Missing (or a dangling link): walk it.
  }
  const abs = resolve(p);
  const root = parse(abs).root;
  return walk(await realpath(root), components(abs.slice(root.length)), { n: 0 });
}
