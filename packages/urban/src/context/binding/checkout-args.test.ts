// Guards the git < 2.44 checkout portability defect class: `git checkout`
// only learned `--end-of-options` in 2.44, so older git (e.g. 2.43 on Ubuntu
// 24.04 LTS) fails every checkout that passes it with "Cannot update paths and
// switch to branch at the same time".

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkoutArgs } from "./index.ts";

const execFileAsync = promisify(execFile);

test("checkoutArgs puts the ref before a trailing `--` and never emits --end-of-options", () => {
  assert.deepEqual(checkoutArgs(["-B", "b"], "main"), ["checkout", "-B", "b", "main", "--"]);
  assert.deepEqual(checkoutArgs([], "v1"), ["checkout", "v1", "--"]);
  assert.ok(!checkoutArgs(["--force"], "main").includes("--end-of-options"));
});

test("checkoutArgs refuses an option-like ref", () => {
  assert.throws(() => checkoutArgs([], "--orphan=x"), /option-like ref/);
  assert.throws(() => checkoutArgs(["-B", "b"], "-x"), /option-like ref/);
});

test("checkoutArgs creates and switches a branch on the installed git", async () => {
  const dir = await mkdtemp(join(tmpdir(), "checkout-args-"));
  try {
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: dir });
    await git("init", "-q", "-b", "main");
    await git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x");
    await git(...checkoutArgs(["-B", "feature"], "main"));
    const { stdout } = await git("rev-parse", "--abbrev-ref", "HEAD");
    assert.equal(stdout.trim(), "feature");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("no source file passes --end-of-options to `git checkout` (use checkoutArgs)", async () => {
  const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const offenders: string[] = [];
  for (const entry of await readdir(srcRoot, { recursive: true })) {
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
    const text = await readFile(join(srcRoot, entry), "utf8");
    for (const line of text.split("\n")) {
      if (/["']checkout["']/.test(line) && line.includes("--end-of-options")) offenders.push(`${entry}: ${line.trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
});
