// canonical-path — resolve every symlink along a path that may not (fully) exist yet. Shared by the
// node and deno host adapters' `HostContext.realPath`, so both canonicalize identically.

import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Bound on symlink hops (matches the usual ELOOP limit). */
const MAX_HOPS = 40;

/**
 * Canonicalize absolute `p`: the deepest EXISTING ancestor is `realpath`ed and the non-existent
 * trailing components are appended verbatim. A DANGLING symlink counts as existing — it is
 * followed to its (resolved) target, since opening/creating through it would write there.
 */
export async function canonicalPath(p: string, hops = 0): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    // Missing (or a dangling link): fall through.
  }
  let isLink = false;
  try {
    isLink = (await lstat(p)).isSymbolicLink();
  } catch {
    isLink = false;
  }
  if (isLink) {
    if (hops >= MAX_HOPS) throw new Error(`too many symlink hops resolving "${p}"`);
    return canonicalPath(resolve(dirname(p), await readlink(p)), hops + 1);
  }
  const parent = dirname(p);
  if (parent === p) return p;
  return join(await canonicalPath(parent, hops), basename(p));
}
