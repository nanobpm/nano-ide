import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { RAW_CARRY_MAX_STREAMS, TranscriptStore } from "./store.ts";
import { REDACTION_CARRY_MAX, SecretRegistry, redactAcross, redactText, redactValue } from "./redact.ts";
import { TRANSCRIPT_CHUNK_TABLE, TRANSCRIPT_TURN_TABLE } from "./schema.ts";
import { encodeTranscriptEvent, parseTranscriptEvent } from "./events.ts";
import { openTestDb, type TestDb } from "./test-db.ts";

let db: TestDb;
afterEach(() => db.close());
beforeEach(() => {
  db = openTestDb();
});

function newStore(opts: { secrets?: string[]; retentionMs?: number; clock?: { now(): number } } = {}): TranscriptStore {
  const store = new TranscriptStore(db, {
    retentionSweep: false,
    secrets: opts.secrets,
    ephemeralRetentionMs: opts.retentionMs,
    clock: opts.clock,
  });
  store.ensureSchema();
  return store;
}

/** Every byte the store has at rest for a stream, plus every byte it serves. */
function allBytes(store: TranscriptStore, stream: string): string {
  const raw = db
    .all<{ chunk: string }>(`SELECT chunk FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ?`, [stream])
    .map((r) => r.chunk)
    .join("\u0000");
  const served = store.read(stream).map((c) => c.chunk).join("");
  const sliced = store.since(stream, 0).entries.map((c) => c.chunk).join("");
  return `${raw}\u0001${served}\u0001${sliced}`;
}

const PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun",
  "VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

/** Each secret shape: the secret bytes that must never be stored, inside realistic text. */
const SHAPES: { kind: string; secret: string; text: (s: string) => string }[] = [
  { kind: "gho", secret: "gho_16C7e42F292c6912E7710c838347Ae178B4a", text: (s) => `token: ${s}\n` },
  { kind: "ghp", secret: "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789", text: (s) => `x ${s} y` },
  { kind: "ghs", secret: "ghs_0123456789abcdefghijABCDEFGHIJ012345", text: (s) => `${s}` },
  { kind: "ghu", secret: "ghu_0123456789abcdefghijABCDEFGHIJ012345", text: (s) => `(${s})` },
  { kind: "github_pat", secret: "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz", text: (s) => `pat=${s}` },
  { kind: "sk", secret: "sk-proj-abcdefghijklmnopqrstuvwxyz012345", text: (s) => `OPENAI ${s}.` },
  { kind: "akia", secret: "AKIAIOSFODNN7EXAMPLE", text: (s) => `aws ${s} ok` },
  {
    kind: "jwt",
    secret: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    text: (s) => `jwt ${s}`,
  },
  { kind: "bearer", secret: "opaqueBearerValue.12345678", text: (s) => `Authorization: Bearer ${s}\n` },
  { kind: "pem", secret: "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun", text: () => `key:\n${PEM}\ndone` },
  { kind: "env-token", secret: "s3cr3tvalue-xyz", text: (s) => `MY_API_TOKEN=${s}\nOTHER=1\n` },
  { kind: "env-password", secret: "hunter2hunter2", text: (s) => `DB_PASSWORD=${s} ` },
  { kind: "env-secret", secret: "abc/def+ghi==", text: (s) => `client_secret=${s}\n` },
  { kind: "env-key", secret: "keyvalue123456", text: (s) => `export SIGNING_KEY=${s}` },
];

for (const shape of SHAPES) {
  test(`redacts ${shape.kind} on append (whole chunk)`, () => {
    const store = newStore();
    store.record("s", [{ offset: 0, chunk: shape.text(shape.secret) }]);
    const bytes = allBytes(store, "s");
    assert.ok(!bytes.includes(shape.secret), `${shape.kind} leaked: ${bytes}`);
    assert.match(store.read("s")[0]?.chunk ?? "", /\[REDACTED:[a-z-]+\]/);
  });

  test(`redacts ${shape.kind} split across every chunk boundary`, () => {
    const full = shape.text(shape.secret);
    const at = full.indexOf(shape.secret);
    for (let cut = at + 1; cut < at + shape.secret.length; cut++) {
      const store = newStore();
      const stream = `s${cut}`;
      store.record(stream, [
        { offset: 0, chunk: full.slice(0, cut) },
        { offset: 1, chunk: full.slice(cut) },
      ]);
      // Strip the markers themselves (e.g. "github-token") before hunting for secret fragments.
      const bytes = allBytes(store, stream).replace(/\[REDACTED:[a-z-]+\]/g, "");
      // Neither the whole secret nor any of its halves (>= 4 chars) may remain.
      assert.ok(!bytes.includes(shape.secret), `${shape.kind}@${cut} leaked whole: ${bytes}`);
      const head = shape.secret.slice(0, cut - at);
      const tail = shape.secret.slice(cut - at);
      for (const half of [head, tail]) {
        if (half.length >= 6) assert.ok(!bytes.includes(half), `${shape.kind}@${cut} leaked "${half}": ${bytes}`);
      }
    }
  });
}

test("a secret split across separate record() calls (and three chunks) is still caught", () => {
  const secret = "gho_16C7e42F292c6912E7710c838347Ae178B4a";
  const store = newStore();
  store.record("s", [{ offset: 0, chunk: `GH=${secret.slice(0, 3)}` }]);
  store.record("s", [{ offset: 1, chunk: secret.slice(3, 10) }]);
  store.record("s", [{ offset: 2, chunk: `${secret.slice(10)} end` }]);
  const bytes = allBytes(store, "s");
  assert.ok(!bytes.includes(secret.slice(10)), bytes);
  assert.ok(!bytes.includes(secret.slice(3, 10)), bytes);
});

test("the `env` leak from 2026-12-11: GH_TOKEN in env output inside JSON-encoded events", () => {
  const secret = "gho_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";
  const store = newStore();
  const ev = encodeTranscriptEvent({
    offset: 0,
    kind: "tool-result",
    callId: "t1",
    ok: true,
    content: `PATH=/usr/bin\nGH_TOKEN=${secret}\nHOME=/root\n`,
  });
  store.record("s", [{ offset: 0, chunk: ev }]);
  const stored = store.read("s")[0]?.chunk ?? "";
  assert.ok(!stored.includes(secret.slice(4)));
  // Redaction keeps the encoded event well-formed.
  const parsed = parseTranscriptEvent({ offset: 0, chunk: stored });
  assert.equal(parsed.kind, "tool-result");
});

test("non-secret text is stored byte-for-byte", () => {
  const store = newStore({ secrets: ["registered-value"] });
  const text = "Hello world — the KEY idea is skill-based. TOKEN count: 42. sk-short";
  store.record("s", [{ offset: 0, chunk: text }]);
  assert.equal(store.read("s")[0]?.chunk, text);
});

test("registered secrets are redacted in turns (content, tool call arguments)", () => {
  const secret = "my-resolved-credential-0xdeadbeef";
  const store = newStore();
  store.registerSecrets([secret]);
  store.recordTurns("s", [
    {
      sequence: 0,
      loopIteration: 0,
      role: "TOOL_RESULT",
      content: [
        { contentType: "TEXT", text: `env shows ${secret}` },
        { contentType: "OBJECT", object: { nested: [`x${secret}`, "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"] } },
      ],
      toolCalls: [{ toolCallId: "c", toolName: "sh", arguments: { cmd: `curl -H "Authorization: Bearer ${secret}"` } }],
    },
  ]);
  const served = JSON.stringify(store.readTurns("s"));
  assert.ok(!served.includes(secret), served);
  assert.ok(!served.includes("ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"), served);
  assert.match(served, /\[REDACTED:registered\]/);
});

/** A tiny deterministic PRNG (mulberry32) so the property test is reproducible. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("property: a random registered secret never appears in read() output", () => {
  const rand = prng(0x683);
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./+=:@ \n\"'{}";
  const pick = (n: number): string => Array.from({ length: n }, () => alphabet[Math.floor(rand() * alphabet.length)]).join("");
  for (let run = 0; run < 300; run++) {
    const secret = pick(8 + Math.floor(rand() * 40));
    const text = `${pick(Math.floor(rand() * 80))}${secret}${pick(Math.floor(rand() * 40))}${secret}${pick(Math.floor(rand() * 80))}`;
    // Chop into random-size chunks (1..12 chars) so the secret straddles boundaries.
    const parts: string[] = [];
    for (let i = 0; i < text.length; ) {
      const n = 1 + Math.floor(rand() * 12);
      parts.push(text.slice(i, i + n));
      i += n;
    }
    const store = newStore({ secrets: [secret] });
    const stream = `p${run}`;
    // Alternate between one batch and per-chunk record() calls.
    if (run % 2 === 0) {
      store.record(stream, parts.map((chunk, offset) => ({ offset, chunk })));
    } else {
      parts.forEach((chunk, offset) => store.record(stream, [{ offset, chunk }]));
    }
    const served = store.read(stream).map((c) => c.chunk).join("");
    assert.ok(!served.includes(secret), `run ${run}: secret ${JSON.stringify(secret)} leaked in ${JSON.stringify(served)}`);
  }
});

test("retention: a completed ephemeral stream is gone once its window elapses, without an explicit sweep()", () => {
  let now = 1_000_000;
  const clock = { now: () => now };
  const store = newStore({ retentionMs: 86_400_000, clock });
  store.flush("eph", { since: () => ({ entries: [{ offset: 0, chunk: "hi" }] }), nextOffset: 1 }, "ephemeral");
  store.record("live", [{ offset: 0, chunk: "x" }]);
  now += 86_400_000 - 1;
  assert.equal(store.read("eph").length, 1, "still within the window");
  now += 2;
  // No sweep() call: every read path enforces retention.
  assert.equal(store.get("eph"), undefined);
  assert.deepEqual(store.read("eph"), []);
  assert.deepEqual(store.since("eph", 0).entries, []);
  assert.deepEqual(
    store.list().map((s) => s.stream),
    ["live"],
  );
  assert.equal(db.all(`SELECT 1 FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = 'eph'`).length, 0, "purged at rest");
});

for (const text of ["monkey=banana", "primaryKey=id", "keyboard=us", "tokenizer=bpe", "KEYBOARD=us", "secretary=jane"]) {
  test(`does not over-redact an ordinary identifier: ${text}`, () => {
    const store = newStore();
    store.record("s", [{ offset: 0, chunk: text }]);
    assert.equal(store.read("s")[0]?.chunk, text);
  });
}

test("rejects an out-of-order offset, so a split secret cannot bypass cross-chunk redaction", () => {
  const store = newStore();
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123";
  store.record("s", [{ offset: 1, chunk: secret.slice(10) }]);
  assert.throws(() => store.record("s", [{ offset: 0, chunk: `tok ${secret.slice(0, 10)}` }]), RangeError);
  assert.equal(store.read("s").length, 1);
});

test("cross-call: an env value continuing with non-token characters is fully redacted", () => {
  const store = newStore();
  store.record("s", [{ offset: 0, chunk: "MY_TOKEN=p" }]);
  store.record("s", [{ offset: 1, chunk: "@ssw%rd done" }]);
  const bytes = allBytes(store, "s");
  assert.ok(!bytes.includes("ssw%rd"), bytes);
  assert.ok(bytes.includes(" done"));
});

for (const [label, secret, next] of [
  ["registered", "hunter2-registered-value", "followup_text"],
  ["aws-access-key", "AKIAABCDEFGHIJKLMNOP", "Zmore_text"],
] as const) {
  test(`cross-call: text after a complete ${label} secret is preserved`, () => {
    const store = newStore({ secrets: ["hunter2-registered-value"] });
    store.record("s", [{ offset: 0, chunk: `x ${secret}` }]);
    store.record("s", [{ offset: 1, chunk: next }]);
    const served = store.read("s").map((c) => c.chunk).join("");
    assert.ok(served.endsWith(next), served);
    assert.ok(!served.includes(secret));
  });
}

for (const secret of ['my"password-x', "back\\slash-x\\", "new\nline-secret"]) {
  test(`registered secret is redacted inside a JSON-encoded event: ${JSON.stringify(secret)}`, () => {
    const store = newStore({ secrets: [secret] });
    const encoded = JSON.stringify({ type: "tool-result", text: `value ${secret} end` });
    store.record("s", [{ offset: 0, chunk: encoded }]);
    const stored = store.read("s").map((c) => c.chunk).join("");
    assert.ok(!stored.includes(JSON.stringify(secret).slice(1, -1)));
    const parsed: { text: string } = JSON.parse(stored);
    assert.ok(!parsed.text.includes(secret));
  });
}

const SECRET = "registered-secret-value-123";
const payloadCases: Array<[string, () => unknown]> = [
  ["object key", () => ({ [SECRET]: "present" })],
  ["toJSON()", () => ({ nested: { toJSON: () => ({ credential: SECRET }) } })],
  ["boxed string", () => ({ s: new String(SECRET) })],
  ["class instance", () => ({ c: new (class { v = SECRET })() })],
];
for (const [label, make] of payloadCases) {
  test(`turn payload cannot leak a registered secret via ${label}`, () => {
    const store = newStore({ secrets: [SECRET] });
    store.recordTurns("s", [
      { sequence: 0, loopIteration: 0, role: "TOOL_RESULT", content: [], toolCalls: [{ toolCallId: "c", toolName: "t", arguments: { v: make() } }] },
    ]);
    const raw = db.all<{ c: string }>(`SELECT tool_calls AS c FROM ${TRANSCRIPT_TURN_TABLE}`).map((r) => r.c).join("");
    assert.ok(!raw.includes(SECRET), raw);
  });
}

test("a __proto__ key in a turn payload round-trips as an own property", () => {
  const store = newStore();
  const args: Record<string, unknown> = JSON.parse('{"__proto__":{"x":1}}');
  store.recordTurns("s", [
    { sequence: 0, loopIteration: 0, role: "TOOL_RESULT", content: [], toolCalls: [{ toolCallId: "c", toolName: "t", arguments: args }] },
  ]);
  const raw = db.all<{ c: string }>(`SELECT tool_calls AS c FROM ${TRANSCRIPT_TURN_TABLE}`).map((r) => r.c).join("");
  assert.ok(raw.includes('"__proto__":{"x":1}'), raw);
});

test("an idle store retires expired ephemeral transcripts via the retention sweeper", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  const store = newStore({ retentionMs: 1000, clock: { now: () => now } });
  store.flush("s", { since: () => ({ entries: [{ offset: 0, chunk: "hello" }] }), nextOffset: 1 }, "ephemeral");
  const stop = store.startRetentionSweeper(1000);
  now = 5000;
  t.mock.timers.tick(1000);
  const raw = db.all(`SELECT 1 FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ?`, ["s"]);
  stop();
  assert.equal(raw.length, 0);
});

test("the default sweep interval is clamped to the timer limit for long retention windows", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const store = newStore({ retentionMs: 30 * 24 * 3600 * 1000 });
  let sweeps = 0;
  store.sweep = () => {
    sweeps++;
    return [];
  };
  const stop = store.startRetentionSweeper();
  t.mock.timers.tick(1000);
  assert.equal(sweeps, 0);
  t.mock.timers.tick(2 ** 31 - 1);
  stop();
  assert.equal(sweeps, 1);
});

test("an explicit sweep interval above the timer limit is rejected", () => {
  const store = newStore();
  assert.throws(() => store.startRetentionSweeper(2 ** 31), RangeError);
});

test("a transiently failing sweep is reported and retried on the next interval", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const store = newStore();
  let sweeps = 0;
  store.sweep = () => {
    sweeps++;
    if (sweeps === 1) throw new Error("SQLITE_BUSY");
    return [];
  };
  const errors: unknown[] = [];
  const stop = store.startRetentionSweeper(1000, (e) => errors.push(e));
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  stop();
  t.mock.timers.tick(1000);
  assert.equal(sweeps, 3);
  assert.equal(errors.length, 1);
});

test("credential names with numeric suffixes are redacted", () => {
  for (const name of ["API_KEY1", "GH_TOKEN2", "DB_PASSWORD10", "client_secret2"]) {
    const out = redactText(`${name}=opaque-credential-value`);
    assert.ok(!out.includes("opaque-credential-value"), out);
    const quoted = redactText(`${name}="opaque credential value"`);
    assert.ok(!quoted.includes("opaque credential"), quoted);
  }
});

test("a marker-prefixed assignment value cannot bypass redaction, and redaction stays idempotent", () => {
  for (const input of [
    "PASSWORD=[REDACTED:env]private-credential",
    'PASSWORD="[REDACTED:env]private credential"',
    "PASSWORD='[REDACTED:env]private credential'",
  ]) {
    const once = redactText(input);
    assert.ok(!once.includes("private"), once);
    assert.equal(redactText(once), once);
  }
});

test("a registered secret is redacted from a nested-serialized object tool result", () => {
  const registry = new SecretRegistry();
  const secret = 'my"password-x';
  registry.register([secret]);
  const content = JSON.stringify({ credential: secret });
  const event = JSON.stringify({ type: "tool_result", content });
  const out = redactText(event, registry);
  const decoded = JSON.parse(JSON.parse(out).content);
  assert.ok(!JSON.stringify(decoded).includes("password-x"), out);
});

for (const secret of ['abcdef\\', 'abcdef"', '"abcdef', 'ab\\cd"ef\\']) {
  test(`a nested-serialized registered secret ${JSON.stringify(secret)} keeps the event parseable`, () => {
    const registry = new SecretRegistry();
    registry.register([secret]);
    const content = JSON.stringify({ credential: secret });
    const event = JSON.stringify({ type: "tool_result", content });
    const out = redactText(event, registry);
    const outer = JSON.parse(out);
    const inner = JSON.parse(outer.content);
    assert.ok(!String(inner.credential).includes("abcdef"), out);
    const once = JSON.stringify({ type: "tool_result", content: secret });
    assert.ok(!String(JSON.parse(redactText(once, registry)).content).includes("abcdef"));
  });
}

test("carry-over reads a bounded tail in one query regardless of history", () => {
  const store = newStore();
  let queries = 0;
  const all = db.all.bind(db);
  for (let i = 0; i < 600; i++) store.record("s", [{ offset: i, chunk: "" }]);
  db.all = ((sql: string, params?: unknown[]) => {
    if (sql.includes("chunk_offset < ?")) queries++;
    return all(sql, params);
  }) satisfies typeof db.all;
  store.record("s", [{ offset: 600, chunk: "x" }]);
  db.all = all;
  assert.equal(queries, 1);
});

// Round-3 regressions (nano-ide#684): each is a variant of "a secret shape or a split
// position the redactor does not recognise leaks verbatim".

function served(store: TranscriptStore, stream = "s"): string {
  return allBytes(store, stream);
}

test("env value containing brackets is redacted, whole and split", () => {
  const whole = newStore();
  whole.record("s", [{ offset: 0, chunk: "DB_PASSWORD=[private-credential] end" }]);
  assert.ok(!served(whole).includes("private-credential"), served(whole));
  db.close();
  db = openTestDb();
  const split = newStore();
  split.record("s", [{ offset: 0, chunk: "DB_PASSWORD=p" }]);
  split.record("s", [{ offset: 1, chunk: "[ss]word end" }]);
  assert.ok(!served(split).includes("[ss]word"), served(split));
  assert.ok(served(split).includes(" end"));
});

for (const text of ['DB_PASSWORD="hunter2" x', "DB_PASSWORD='hunter2' x", JSON.stringify({ t: 'DB_PASSWORD="hunter2" x' })]) {
  test(`quoted assignment value is redacted: ${text}`, () => {
    const store = newStore();
    store.record("s", [{ offset: 0, chunk: text }]);
    const out = served(store);
    assert.ok(!out.includes("hunter2"), out);
    if (text.startsWith("{")) JSON.parse(store.read("s").map((c) => c.chunk).join(""));
  });
}

test("a long JSON-escaped registered secret split into small chunks is redacted", () => {
  const secret = '"'.repeat(300);
  const store = newStore({ secrets: [secret] });
  const escaped = JSON.stringify(secret).slice(1, -1);
  const text = `a ${escaped} b`;
  for (let i = 0, o = 0; i < text.length; i += 64, o++) store.record("s", [{ offset: o, chunk: text.slice(i, i + 64) }]);
  assert.ok(!store.read("s").map((c) => c.chunk).join("").includes('\\"\\"\\"\\"'), served(store));
});

test("adjacent registered + github token keep the token's continuation", () => {
  const store = newStore({ secrets: ["known-credential!"] });
  store.record("s", [{ offset: 0, chunk: "known-credential!gho_abcdefghijklmnopqrst" }]);
  store.record("s", [{ offset: 1, chunk: "uvwxyz end" }]);
  const out = served(store);
  assert.ok(!out.includes("uvwxyz"), out);
  assert.ok(out.includes(" end"));
});

for (const [short, long] of [
  ["abcdef", "abcdef:private-suffix"],
  ["shared-credential", "shared-credential-more-sensitive-data"],
] as const) {
  test(`a registered prefix does not leak the longer credential's suffix: ${long}`, () => {
    const store = newStore({ secrets: [short, long] });
    store.record("s", [{ offset: 0, chunk: `x ${short}` }]);
    store.record("s", [{ offset: 1, chunk: `${long.slice(short.length)} end` }]);
    const out = served(store);
    assert.ok(!out.includes(long.slice(short.length)), out);
    assert.ok(out.includes(" end"));
  });
}

test("a registered secret appended one character per chunk is redacted (row limit does not cap the window)", () => {
  const secret = "q".repeat(150) + "Z".repeat(150);
  const store = newStore({ secrets: [secret] });
  for (let i = 0; i < secret.length; i++) store.record("s", [{ offset: i, chunk: secret[i] ?? "" }]);
  assert.ok(!store.read("s").map((c) => c.chunk).join("").includes("ZZZZZZ"), served(store));
});

test("empty chunks do not hide a preceding marker's continuation", () => {
  const store = newStore();
  store.record("s", [{ offset: 0, chunk: "MY_TOKEN=p" }]);
  for (let i = 1; i <= 300; i++) store.record("s", [{ offset: i, chunk: "" }]);
  store.record("s", [{ offset: 301, chunk: "ssword end" }]);
  const out = served(store);
  assert.ok(!out.includes("ssword"), out);
});

test("an encrypted PEM block with headers is redacted through END", () => {
  const pem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "Proc-Type: 4,ENCRYPTED",
    "DEK-Info: AES-128-CBC,3F17F5316E2BAC89",
    "",
    "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  for (const text of [`${pem}\ntrailer`, JSON.stringify({ t: `${pem}\ntrailer` })]) {
    db.close();
    db = openTestDb();
    const store = newStore();
    for (let i = 0, o = 0; i < text.length; i += 40, o++) store.record("s", [{ offset: o, chunk: text.slice(i, i + 40) }]);
    const out = served(store);
    assert.ok(!out.includes("MIIEowIBAAKCAQEAu1SU1"), out);
    assert.ok(!out.includes("3F17F5316E2BAC89"), out);
  }
});

test("a quoted assignment split at whitespace stays redacted through the closing quote", () => {
  const store = newStore();
  store.record("s", [{ offset: 0, chunk: 'DB_PASSWORD="initial' }]);
  store.record("s", [{ offset: 1, chunk: ' sensitive passphrase" end' }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("sensitive"), out);
  assert.ok(!out.includes("passphrase"), out);
  assert.ok(out.includes('" end'), out);
});

test("a registered value's progress survives several appends", () => {
  const store = newStore({ secrets: ["abcdef", "abcdef:private-suffix"] });
  for (const [o, chunk] of ["x abcdef", ":private-", "suffix end"].entries()) store.record("s", [{ offset: o, chunk }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("suffix"), out);
  assert.ok(!out.includes("private"), out);
  assert.ok(out.includes(" end"), out);
});

test("a registered value whose prefix is a built-in shape is redacted across a split", () => {
  const secret = "ghp_abcdefghijklmnopqrst:private-suffix";
  const store = newStore({ secrets: [secret] });
  store.record("s", [{ offset: 0, chunk: `x ${secret.slice(0, secret.indexOf(":"))}` }]);
  store.record("s", [{ offset: 1, chunk: `${secret.slice(secret.indexOf(":"))} end` }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("private-suffix"), out);
  assert.ok(out.includes(" end"), out);
});

test("a long JWT appended in small chunks is redacted (window reaches the token start)", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64url");
  const jwt = `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64(JSON.stringify({ claim: "p".repeat(1200) }))}.${"S".repeat(43)}`;
  const text = `token ${jwt} end`;
  const store = newStore();
  for (let i = 0, o = 0; i < text.length; i += 100, o++) store.record("s", [{ offset: o, chunk: text.slice(i, i + 100) }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("eyJhbGci"), out);
  assert.ok(!out.includes("SSSSSSSS"), out);
  assert.ok(out.includes(" end"), out);
});

test("a NUL-prefixed fragment still enters carry-over", () => {
  const store = newStore({ secrets: ["registered-credential"] });
  store.record("s", [{ offset: 0, chunk: "\u0000registe" }]);
  store.record("s", [{ offset: 1, chunk: "red-credential end" }]);
  const out = allBytes(store, "s");
  assert.ok(!out.replaceAll("[REDACTED:registered]", "").includes("registe"), out);
  assert.ok(!out.includes("credential"), out);
});

test("benign text after a non-registered marker keeps a short coincidental overlap with a registered value", async () => {
  const { redactAcross, SecretRegistry } = await import("./redact.ts");
  const registry = new SecretRegistry();
  registry.register(["abcdef"]);
  const prev = ["key [REDACTED:aws-access-key]"];
  assert.equal(redactAcross(prev, " foo bar", registry).chunk, " foo bar");
  assert.equal(redactAcross(prev, "foo bar", registry).chunk, "foo bar");
  assert.equal(redactAcross(prev, "e", registry).chunk, "e");
});

// Round-5 regressions (nano-ide#684): the redactor re-scanned *already-redacted* text, so
// a split secret's continuation had to be guessed from the marker. The store now keeps
// the raw (unredacted) carry-over in memory and re-scans it, so a split append redacts
// exactly like the same text in one chunk.

let partsStream = 0;
/** Record `parts` on a fresh stream, so every call exercises its own split (no offset reuse). */
function recordParts(store: TranscriptStore, parts: readonly string[]): string {
  const stream = `parts-${partsStream++}`;
  parts.forEach((chunk, offset) => store.record(stream, [{ offset, chunk }]));
  return allBytes(store, stream);
}

for (const [label, text, hidden] of [
  ["double-quoted with apostrophe", `DB_PASSWORD="ab'private-tail" end`, "private-tail"],
  ["single-quoted with double quote", `DB_PASSWORD='ab"private-tail' end`, "private-tail"],
  ["JSON-escaped with apostrophe", JSON.stringify({ t: `DB_PASSWORD="ab'private-tail" end` }), "private-tail"],
] as const) {
  test(`a quoted value runs to its matching closing delimiter (${label}), whole and split`, () => {
    for (let cut = 0; cut <= text.length; cut++) {
      db.close();
      db = openTestDb();
      const out = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
      assert.ok(!out.includes(hidden), `cut ${cut}: ${out}`);
      assert.ok(out.includes("end"), `cut ${cut}: ${out}`);
    }
  });
}

test("a registered secret whose built-in-shaped prefix was redacted before a mid-value boundary", () => {
  const out = recordParts(newStore({ secrets: ["ghp_abcdefghijklmnopqrst:private-suffix"] }), [
    "x ghp_abcdefghijklmnopqrst:private-",
    "suffix end",
  ]);
  assert.ok(!out.includes("suffix"), out);
  assert.ok(!out.includes("private"), out);
  assert.ok(out.includes(" end"), out);
});

test("a registered secret continued by tiny chunks after a built-in match", () => {
  const out = recordParts(newStore({ secrets: ["ghp_abcdefghijklmnopqrst:private-suffix"] }), [
    "ghp_abcdefghijklmnopqrst",
    ":pr",
    "ivate-suffix end",
  ]);
  assert.ok(!out.includes("ivate"), out);
  assert.ok(!out.includes(":pr"), out);
  assert.ok(out.includes(" end"), out);
});

test("text after a complete registered secret is preserved (no suffix guessing)", () => {
  const out = recordParts(newStore({ secrets: ["abcdef"] }), ["abcdef", "function returns"]);
  assert.ok(out.includes("function returns"), out);
});

test("a token-shaped prefix inside an assignment keeps the assignment's continuation", () => {
  const whole = recordParts(newStore(), ["MY_TOKEN=ghp_abcdefghijklmnopqrst@private-suffix end"]);
  assert.ok(!whole.includes("private-suffix"), whole);
  db.close();
  db = openTestDb();
  const split = recordParts(newStore(), ["MY_TOKEN=ghp_abcdefghijklmnopqrst", "@private-suffix end"]);
  assert.ok(!split.includes("private-suffix"), split);
  assert.ok(split.includes(" end"), split);
});

test("redaction stays monotonic as the assignment name slides out of the raw carry-over", () => {
  const store = newStore();
  const parts = ["MY_TOKEN=", "private-value", ...Array.from({ length: 40 }, () => ` ${"w".repeat(30)}`)];
  const out = recordParts(store, parts);
  assert.ok(!out.includes("private-value"), out);
});

test("a fresh store over the same database (no raw carry-over) still redacts a split secret", () => {
  newStore().record("s", [{ offset: 0, chunk: "MY_TOKEN=p" }]);
  const restarted = newStore();
  restarted.record("s", [{ offset: 1, chunk: "ssword" }]);
  restarted.record("s", [{ offset: 2, chunk: "-more end" }]);
  const out = allBytes(restarted, "s");
  assert.ok(!out.includes("ssword"), out);
  assert.ok(!out.includes("more"), out);
  assert.ok(out.includes(" end"), out);
});

test("a JSON-encoded single-quoted value with an escaped double quote is redacted to its closing quote", () => {
  const text = JSON.stringify({ t: `DB_PASSWORD='ab"private-tail' end` });
  for (let cut = 0; cut <= text.length; cut++) {
    db.close();
    db = openTestDb();
    const out = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
    assert.ok(!out.includes("private-tail"), `cut ${cut}: ${out}`);
    assert.ok(out.includes("end"), `cut ${cut}: ${out}`);
  }
  const whole = recordParts((db.close(), (db = openTestDb()), newStore()), [text]);
  assert.doesNotThrow(() => JSON.parse(whole.split("\u0001")[1] ?? ""), whole);
});

for (const scheme of ["bearer", "BEARER", "BeArEr"]) {
  test(`the bearer scheme is matched case-insensitively (${scheme})`, () => {
    const out = recordParts(newStore(), [`Authorization: ${scheme} opaque-token-value-123\n`]);
    assert.ok(!out.includes("opaque-token-value-123"), out);
  });
}

for (const [label, secret] of [
  ["object key", "object"],
  ["arguments key", "arguments"],
  ["contentType discriminant", "OBJECT"],
  ["toolCallId key", "toolCallId"],
  ["toolName key", "toolName"],
] as const) {
  test(`a registered secret equal to a turn envelope ${label} keeps the turn readable`, () => {
    const store = newStore({ secrets: [secret] });
    store.recordTurns("s", [
      {
        sequence: 0,
        loopIteration: 0,
        role: "TOOL_RESULT",
        content: [
          { contentType: "TEXT", text: `leak ${secret}` },
          { contentType: "OBJECT", object: { [secret]: secret } },
        ],
        toolCalls: [{ toolCallId: "c", toolName: "sh", arguments: { cmd: `x ${secret}` } }],
      },
    ]);
    const turns = store.readTurns("s");
    assert.equal(turns.length, 1);
    const served = JSON.stringify(turns[0]?.content.map((b) => [b.text, b.object])) + JSON.stringify(turns[0]?.toolCalls[0]?.arguments);
    assert.ok(!served.includes(secret), served);
  });
}

test("raw carry-over survives a row wholly redacted to empty", () => {
  const out = recordParts(newStore({ secrets: ["ghp_abcdefghijklmnopqrst:private-suffix"] }), [
    "ghp_abcdefghijklmnopqr",
    "st",
    ":pr",
    "ivate-suffix end",
  ]);
  assert.ok(!out.includes("ivate"), out);
  assert.ok(!out.includes("suffix"), out);
  assert.ok(out.includes(" end"), out);
});

test("a failed record batch rolls back the raw carry-over with the database", () => {
  const store = newStore({ secrets: ["ghp_abcdefghijklmnopqrst:private-suffix"] });
  store.record("s", [{ offset: 0, chunk: "x ghp_abcdefghijklmnopqrst:private-" }]);
  assert.throws(() =>
    store.record("s", [
      { offset: 1, chunk: "discarded" },
      { offset: -1, chunk: "bad" },
    ]),
  );
  store.record("s", [{ offset: 1, chunk: "suffix end" }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("suffix"), out);
  assert.ok(!out.includes("discarded"), out);
  assert.ok(out.includes(" end"), out);
});

// Round-7 regressions (nano-ide#684).

for (const [label, text, hidden] of [
  ["double-quoted with escaped quote", `DB_PASSWORD="ab\\"private-tail" end`, "private-tail"],
  ["JSON-escaped with escaped quote", JSON.stringify({ t: `DB_PASSWORD="ab\\"private-tail" end` }), "private-tail"],
  ["JSON-escaped with escaped backslash", JSON.stringify({ t: `DB_PASSWORD="ab\\\\private-tail" end` }), "private-tail"],
] as const) {
  test(`an escaped quote is interior to a quoted value (${label}), whole and split`, () => {
    for (let cut = 0; cut <= text.length; cut++) {
      db.close();
      db = openTestDb();
      const out = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
      assert.ok(!out.includes(hidden), `cut ${cut}: ${out}`);
      assert.ok(out.includes("end"), `cut ${cut}: ${out}`);
    }
    if (text.startsWith("{")) {
      const store = newStore();
      store.record("j", [{ offset: 0, chunk: text }]);
      JSON.parse(store.read("j").map((c) => c.chunk).join(""));
    }
  });
}

test("a registered secret whose middle was stored after a marker is redacted after a restart", () => {
  const secrets = ["ghp_abcdefghijklmnopqrst:private-suffix"];
  newStore({ secrets }).record("s", [{ offset: 0, chunk: "x ghp_abcdefghijklmnopqrst:private-" }]);
  const restarted = newStore({ secrets });
  restarted.record("s", [{ offset: 1, chunk: "suffix end" }]);
  const out = allBytes(restarted, "s");
  assert.ok(!out.includes("suffix"), out);
  assert.ok(!out.includes("private"), out);
  assert.ok(out.includes(" end"), out);
});

test("a registered secret whose middle was stored after a marker is redacted after raw-carry eviction", () => {
  const store = newStore({ secrets: ["ghp_abcdefghijklmnopqrst:private-suffix"] });
  store.record("s", [{ offset: 0, chunk: "x ghp_abcdefghijklmnopqrst:private-" }]);
  for (let n = 0; n <= RAW_CARRY_MAX_STREAMS; n++) store.record(`other-${n}`, [{ offset: 0, chunk: "noise" }]);
  store.record("s", [{ offset: 1, chunk: "suffix end" }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("suffix"), out);
  assert.ok(!out.includes("private"), out);
  assert.ok(out.includes(" end"), out);
});

// Past REDACTION_CARRY_MAX the raw carry is dropped; the inferred-continuation fallback must
// still redact the token run it was carrying.
test("the raw carry-over stays bounded when token-only chunks are stored empty", () => {
  const store = newStore();
  store.record("s", [{ offset: 0, chunk: "MY_TOKEN=a" }]);
  const piece = "b".repeat(1024);
  const total = 2 * REDACTION_CARRY_MAX;
  let offset = 1;
  for (let sent = 0; sent < total; sent += piece.length) store.record("s", [{ offset: offset++, chunk: piece }]);
  store.record("s", [{ offset: offset++, chunk: " end" }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("bbbb"), "token continuation leaked");
  assert.ok(out.includes(" end"), out.slice(-200));
});

test("a signed JWT with an empty claims object (short payload) is redacted", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.e30.abcdefghijklmnopqrstuv";
  const out = redactText(`token ${jwt} end`);
  assert.ok(!out.includes("abcdefghij"), out);
  assert.ok(out.includes(" end"), out);
});

test("JSON-escaped whitespace before a token is a boundary for every token shape", () => {
  const tokens = [
    "gho_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij",
    "sk-ABCDEFGHIJKLMNOPQRSTUV",
    "AKIAABCDEFGHIJKLMNOP",
    "eyJhbGciOiJIUzI1NiJ9.e30.abcdefghijklmnopqrstuv",
    "Bearer abcdefghijklmnop",
    "MY_PASSWORD=privatevalue",
  ];
  for (const esc of ["\n", "\t", "\r"]) {
    for (const token of tokens) {
      const encoded = JSON.stringify({ result: `line${esc}${token}` });
      const direct = redactText(encoded);
      assert.ok(!direct.includes(token), `${JSON.stringify(esc)} ${direct}`);
      db.close();
      db = openTestDb();
      const stored = recordParts(newStore(), [encoded]);
      assert.ok(!stored.includes(token), stored);
      assert.doesNotThrow(() => JSON.parse(direct), direct);
    }
  }
});

test("a double-quoted value ending in a pending escape is continued after a restart", () => {
  for (const [first, second] of [
    ['DB_PASSWORD="initial\\', '"private-tail" end'],
    ['DB_PASSWORD="initial\\', '\\private-tail" end'],
    ['DB_PASSWORD="initial', '\\"private-tail" end'],
  ] as const) {
    db.close();
    db = openTestDb();
    newStore().record("s", [{ offset: 0, chunk: first }]);
    const restarted = newStore();
    restarted.record("s", [{ offset: 1, chunk: second }]);
    const out = allBytes(restarted, "s");
    assert.ok(!out.includes("private-tail"), out);
    assert.ok(out.includes(" end"), out);
  }
});

test("truncating the marker row keeps the pending redaction context for the next chunk", () => {
  const store = newStore();
  store.open("s", "long-lived");
  store.record("s", [{ offset: 0, chunk: "MY_TOKEN=p" }]);
  store.record("s", [{ offset: 1, chunk: "assword" }]);
  store.truncateBefore("s", 1);
  store.record("s", [{ offset: 2, chunk: "sensitive end" }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("sensitive"), out);
  assert.ok(out.includes(" end"), out);
});

test("a JSON-encoded single-quoted value with an escaped apostrophe is redacted through its closing quote", () => {
  const encoded = JSON.stringify({ t: "DB_PASSWORD='ab\\'private-tail' end" });
  const direct = redactText(encoded);
  assert.ok(!direct.includes("private-tail"), direct);
  assert.doesNotThrow(() => JSON.parse(direct), direct);
  const cut = encoded.indexOf("private");
  const stored = recordParts(newStore(), [encoded.slice(0, cut), encoded.slice(cut)]);
  assert.ok(!stored.includes("private-tail"), stored);
});

test("JSON-encoded whitespace between Bearer and its value is a separator", () => {
  for (const esc of ["\t", "\n", "\r"]) {
    const encoded = JSON.stringify({ t: `Authorization: Bearer${esc}opaque-token-value-123` });
    const direct = redactText(encoded);
    assert.ok(!direct.includes("opaque-token"), direct);
    assert.doesNotThrow(() => JSON.parse(direct), direct);
  }
});

test("an interleaved store handle's redaction is not undone by another handle's stale raw carry", () => {
  const a = newStore();
  const b = newStore();
  a.record("s", [{ offset: 0, chunk: "ghp_abcdefghijklmnopqr" }]);
  b.record("s", [{ offset: 1, chunk: "st" }]);
  a.record("s", [{ offset: 2, chunk: " end" }]);
  const out = allBytes(a, "s");
  assert.ok(!out.includes("ghp_abcdefghijklmnopqr"), out);
  assert.ok(out.includes(" end"), out);
});

test("truncation followed by exceeding the raw carry cap still redacts the continuation", () => {
  const store = newStore();
  store.open("s", "long-lived");
  store.record("s", [{ offset: 0, chunk: "MY_TOKEN=p" }]);
  store.truncateBefore("s", 1);
  store.record("s", [{ offset: 1, chunk: "b".repeat(REDACTION_CARRY_MAX) }]);
  store.record("s", [{ offset: 2, chunk: "sensitive end" }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("sensitive"), out.slice(-200));
  assert.ok(out.includes(" end"), out.slice(-200));
});

for (const tails of [
  ["sensitive", "more-private-tail end"],
  ["sens", "itive", "more", "-private-tail end"],
]) {
  test(`truncation + carry overflow keeps the open-secret context across ${tails.length} continuation chunks`, () => {
    const store = newStore();
    store.open("s", "long-lived");
    store.record("s", [{ offset: 0, chunk: "MY_TOKEN=p" }]);
    store.truncateBefore("s", 1);
    store.record("s", [{ offset: 1, chunk: "b".repeat(REDACTION_CARRY_MAX) }]);
    tails.forEach((chunk, n) => store.record("s", [{ offset: 2 + n, chunk }]));
    const out = allBytes(store, "s");
    for (const secret of ["sens", "itive", "more", "private-tail"]) assert.ok(!out.includes(secret), out.slice(-200));
    assert.ok(out.endsWith(" end"), out.slice(-200));
    // Once the value terminates, later text is stored verbatim.
    store.record("s", [{ offset: 2 + tails.length, chunk: " visible" }]);
    assert.ok(allBytes(store, "s").endsWith(" end visible"));
  });
}

test("a single oversized append is not retained whole in the raw carry, yet its continuation is redacted", () => {
  const store = newStore();
  store.record("s", [{ offset: 0, chunk: `x ${"y ".repeat(REDACTION_CARRY_MAX)}MY_TOKEN=p` }]);
  store.record("s", [{ offset: 1, chunk: "sensitive end" }]);
  const out = allBytes(store, "s");
  assert.ok(!out.includes("sensitive"), out.slice(-200));
  assert.ok(out.includes(" end"), out.slice(-200));
  assert.ok(store.rawCarryLength("s") <= REDACTION_CARRY_MAX, String(store.rawCarryLength("s")));
});

// Round-10 regressions (nano-ide#684).

for (const [label, text] of [
  ["raw interior backslash", "DB_PASSWORD=prefix\\sensitive-tail end"],
  ["JSON-escaped interior backslash", JSON.stringify({ t: "DB_PASSWORD=prefix\\sensitive-tail end" })],
  ["JSON-escaped interior quote", JSON.stringify({ t: 'DB_PASSWORD=prefix"sensitive-tail end' })],
] as const) {
  test(`an unquoted value with an ${label} is redacted through its end, whole and split`, () => {
    for (let cut = 0; cut <= text.length; cut++) {
      db.close();
      db = openTestDb();
      const out = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
      assert.ok(!out.includes("sensitive"), `cut ${cut}: ${out}`);
      assert.ok(out.includes("end"), `cut ${cut}: ${out}`);
      db.close();
      db = openTestDb();
      newStore().record("r", [{ offset: 0, chunk: text.slice(0, cut) }]);
      const restarted = newStore();
      restarted.record("r", [{ offset: 1, chunk: text.slice(cut) }]);
      const after = allBytes(restarted, "r");
      assert.ok(!after.includes("sensitive"), `restart cut ${cut}: ${after}`);
    }
    if (text.startsWith("{")) {
      const store = newStore();
      store.record("j", [{ offset: 0, chunk: text }]);
      JSON.parse(store.read("j").map((c) => c.chunk).join(""));
    }
  });
}

for (const [label, evict] of [["restart", false], ["raw-carry eviction", true]] as const) {
  test(`a registered secret continued by tiny chunks after a stored marker is redacted after ${label}`, () => {
    const secrets = ["ghp_abcdefghijklmnopqrst:private-suffix"];
    newStore({ secrets }).record("s", [{ offset: 0, chunk: "x ghp_abcdefghijklmnopqrst" }]);
    const store = newStore({ secrets });
    if (evict) for (let n = 0; n <= RAW_CARRY_MAX_STREAMS; n++) store.record(`o-${n}`, [{ offset: 0, chunk: "noise" }]);
    let offset = 1;
    for (const part of [":pr", "iv", "ate-suffix end"]) store.record("s", [{ offset: offset++, chunk: part }]);
    const out = allBytes(store, "s");
    assert.ok(!out.includes("suffix"), out);
    assert.ok(!out.includes("ivate"), out);
    assert.ok(out.includes(" end"), out);
  });
}

test("secret names with leading, trailing or repeated underscores are redacted whole and split", () => {
  for (const name of ["_API_KEY", "API_KEY_", "MY__TOKEN", "__secret__"]) {
    const text = `${name}=private-credential end`;
    const direct = redactText(text);
    assert.ok(!direct.includes("private-credential"), direct);
    assert.ok(direct.includes(" end"), direct);
    db.close();
    db = openTestDb();
    const cut = text.indexOf("private") + 3;
    const stored = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
    assert.ok(!stored.includes("credential"), stored);
    assert.ok(stored.includes(" end"), stored);
  }
});

test("a raw backslash-letter pair inside an unquoted value is secret data, not whitespace", () => {
  for (const letter of ["n", "r", "t", "b", "f"]) {
    const text = `DB_PASSWORD=prefix\\${letter}ewsecret end`;
    const direct = redactText(text);
    assert.ok(!direct.includes("ewsecret"), direct);
    assert.ok(direct.includes(" end"), direct);
    db.close();
    db = openTestDb();
    const cut = text.indexOf("\\") + 1;
    const stored = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
    assert.ok(!stored.includes("ewsecret"), stored);
    assert.ok(stored.includes(" end"), stored);
  }
});

test("an unterminated quoted assignment inside a JSON event keeps the event parseable", () => {
  for (const content of ["DB_PASSWORD='private-credential", "API_KEY=\"private-credential", "TOKEN=private-credential"]) {
    const out = redactText(JSON.stringify({ content }));
    assert.doesNotMatch(out, /private-credential/);
    assert.equal(typeof JSON.parse(out).content, "string", out);
  }
  // A terminated single-quoted raw value still redacts through an interior double quote.
  assert.equal(redactText(`PASSWORD='a"b c'`), `PASSWORD='[REDACTED:env]'`);
});

test("a registered value ending or starting with a quote does not consume JSON delimiters", () => {
  for (const secret of ['abcdef"', '"abcdef', "abcdef\\"]) {
    const registry = new SecretRegistry();
    registry.register([secret]);
    const encoded = JSON.stringify({ content: "abcdef" });
    assert.ok(JSON.parse(redactText(encoded, registry)), secret);
    // The plaintext secret's characters are still redacted.
    assert.doesNotMatch(redactText(`x ${secret} y`, registry), /abcdef/);
  }
});

test("an outer rollback of a handle's write cannot let its stale raw carry overwrite another handle's row", () => {
  const a = newStore();
  const b = newStore();
  a.record("s", [{ offset: 0, chunk: "ghp_abcdefghijklmnopqr" }]);
  db.exec("BEGIN");
  a.record("s", [{ offset: 1, chunk: " " }]);
  db.exec("ROLLBACK");
  b.record("s", [{ offset: 1, chunk: "st" }]);
  a.record("s", [{ offset: 2, chunk: "uvwxyz" }]);
  const bytes = allBytes(a, "s");
  assert.doesNotMatch(bytes, /ghp_|abcdefghij/);
});

test("credential names with an upper-case keyword glued to a prefix are redacted (PGPASSWORD, GHTOKEN, APIKEY)", () => {
  for (const name of ["PGPASSWORD", "GHTOKEN", "APIKEY", "MYSQL_ROOTPASSWORD"]) {
    const text = `${name}=postgres-credential end`;
    const direct = redactText(text);
    assert.ok(!direct.includes("postgres-credential"), direct);
    const cut = text.indexOf("credential");
    const stored = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
    assert.ok(!stored.includes("credential"), stored);
  }
  // Lower-case keywords stay whole segments: ordinary identifiers are untouched.
  assert.equal(redactText("monkey=banana primaryKey=x"), "monkey=banana primaryKey=x");
});

test("a quoted value spanning a real newline is redacted through its closing quote, whole and split", () => {
  for (const q of ['"', "'"]) {
    const text = `DB_PASSWORD=${q}first\nprivate-tail${q} end`;
    const direct = redactText(text);
    assert.ok(!direct.includes("private-tail"), direct);
    assert.ok(direct.includes(" end"), direct);
    const cut = text.indexOf("private");
    const stored = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
    assert.ok(!stored.includes("private-tail"), stored);
    assert.ok(stored.includes(" end"), stored);
  }
});

test("a single-quoted value never runs past its enclosing JSON string into a later field", () => {
  const encoded = JSON.stringify({ content: "PASSWORD='private-credential", callId: "don't" });
  const direct = redactAcross([], encoded).chunk;
  assert.ok(!direct.includes("private-credential"), direct);
  assert.equal(JSON.parse(direct).callId, "don't");
});

test("appends after a text prefix and many empty chunks read a bounded number of rows", () => {
  const store = newStore();
  store.record("s", [{ offset: 0, chunk: "hello world " }]);
  const all = db.all.bind(db);
  let maxRows = 0;
  db.all = <T,>(sql: string, params?: unknown[]): T[] => {
    const rows = all<T>(sql, params);
    maxRows = Math.max(maxRows, rows.length);
    return rows;
  };
  for (let i = 1; i < 400; i++) store.record("s", [{ offset: i, chunk: "" }]);
  db.all = all;
  assert.ok(maxRows <= 4, `a single query returned ${maxRows} rows`);
});

// Round-17 regressions (nano-ide#684).

for (const [label, text] of [
  ["comma", `DB_PASSWORD='prefix",private-credential-tail' end`],
  ["colon", `DB_PASSWORD='prefix":private-credential-tail' end`],
  ["brace", `DB_PASSWORD='prefix"}private-credential-tail' end`],
] as const) {
  test(`a single-quoted value holding a raw '"' + ${label} is redacted to its matching quote, whole and split`, () => {
    for (const out of [redactText(text), redactValue({ t: text }), JSON.stringify(redactValue([text]))]) {
      const s = typeof out === "string" ? out : JSON.stringify(out);
      assert.ok(!s.includes("private-credential"), s);
      assert.ok(s.includes(" end"), s);
    }
    for (let cut = 0; cut <= text.length; cut++) {
      const out = recordParts(newStore(), [text.slice(0, cut), text.slice(cut)]);
      assert.ok(!out.includes("private-credential"), `cut ${cut}: ${out}`);
      assert.ok(out.includes(" end"), `cut ${cut}: ${out}`);
    }
  });
}

test("a JSON-encoded event keeps its envelope around an unterminated single-quoted value", () => {
  const event = JSON.stringify({ a: "DB_PASSWORD='abc", b: "x'" });
  assert.deepEqual(Object.keys(JSON.parse(redactAcross([], event).chunk)), ["a", "b"]);
});

test("a rolled-back truncation below the floor, refilled by another handle, invalidates the raw carry", () => {
  const a = newStore();
  const b = newStore();
  a.record("r", [{ offset: 0, chunk: "ghp_abcdefghijklmnopqr" }]);
  db.exec("BEGIN");
  a.record("r", [{ offset: 1, chunk: " " }]);
  a.truncateBefore("r", 2);
  db.exec("ROLLBACK");
  b.record("r", [{ offset: 1, chunk: "st" }]);
  a.record("r", [{ offset: 2, chunk: "uvwxyz" }]);
  assert.doesNotMatch(allBytes(a, "r"), /ghp_|abcdefghij/);
});

for (const [label, prim] of [["number", "123"], ["negative number", "-4.5"], ["true", "true"], ["false", "false"], ["null", "null"]] as const) {
  test(`a single-quoted value stops at its JSON string boundary before a ${label} array element`, () => {
    const encoded = `["PASSWORD='private",${prim},"x'"]`;
    const out = redactAcross([], encoded).chunk;
    assert.ok(!out.includes("private"), out);
    assert.deepEqual(JSON.parse(out).slice(1), [JSON.parse(prim), "x'"]);
  });
}

test("an unterminated private key before an escaped quote keeps a JSON-encoded event parseable, whole and split", () => {
  const encoded = JSON.stringify({ content: '-----BEGIN PRIVATE KEY-----\nYWJj\n"done"' });
  const out = redactAcross([], encoded).chunk;
  assert.ok(!out.includes("YWJj"), out);
  assert.match(JSON.parse(out).content, /"done"$/);
  const store = newStore();
  const cut = encoded.indexOf("YWJj") + 2;
  store.record("pk", [{ offset: 0, chunk: encoded.slice(0, cut) }]);
  store.record("pk", [{ offset: cut, chunk: encoded.slice(cut) }]);
  const bytes = allBytes(store, "pk");
  assert.ok(!bytes.includes("YWJj"), bytes);
  assert.match(JSON.parse(store.read("pk").map((c) => c.chunk).join("")).content, /"done"$/);
});

for (const secret of ['abcdef\\"', '\\"abcdef', "abcdef\\\\"]) {
  test(`a registered raw form ${JSON.stringify(secret)} never splits a JSON escape pair`, () => {
    const decoded = secret.replace(/\\(["\\])/g, "$1");
    const encoded = JSON.stringify({ content: `x${decoded}y` });
    const out = redactAcross([], encoded, registryOf(secret)).chunk;
    assert.ok(!out.includes("abcdef"), out);
    JSON.parse(out);
  });
}

function registryOf(secret: string): SecretRegistry {
  const registry = new SecretRegistry();
  registry.register([secret]);
  return registry;
}

test("a token after a JSON \\u-escaped control character is redacted (encoded boundary class)", () => {
  const token = "gho_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";
  for (const ctl of ["\u0000", "\u0001", "\u001f", "\u000b"]) {
    const encoded = JSON.stringify(`x${ctl}${token}`);
    const out = redactText(encoded);
    assert.ok(!out.includes(token), `token leaked after ${JSON.stringify(ctl)}: ${out}`);
    assert.doesNotThrow(() => JSON.parse(out));
  }
});

test("a bearer token separated by a JSON \\u-escaped whitespace control is redacted (encoded separator class)", () => {
  const secret = "abcdefgh12345678";
  for (const ctl of ["\u000b", "\u000c", "\u001c", "\u001f"]) {
    const encoded = JSON.stringify(`Bearer${ctl}${secret}`);
    const out = redactText(encoded);
    assert.ok(!out.includes(secret), `bearer leaked after ${JSON.stringify(ctl)}: ${out}`);
    assert.doesNotThrow(() => JSON.parse(out));
  }
});
