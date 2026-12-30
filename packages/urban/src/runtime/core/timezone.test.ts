import { test } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { DAY_FORMATTER_CACHE_MAX, VIEWER_TIMEZONE_HEADER, canonicalTimeZone, zoneCacheLookups,
  zoneCacheSize, hostTimeZone, hostZoneFrom, isIanaTimeZone, localDay, viewerTimeZone } from "./timezone.ts";

// A zone guaranteed to differ from the host's, so the test proves the viewer zone — not the host
// zone — drives the bucket (UTC+14 vs UTC-11 are a whole calendar day apart).
const NON_HOST_ZONE = hostTimeZone() === "Pacific/Kiritimati" ? "Pacific/Pago_Pago" : "Pacific/Kiritimati";

const withHeader = (value?: string): { headers: Headers } => ({
  headers: new Headers(value === undefined ? {} : { [VIEWER_TIMEZONE_HEADER]: value }),
});

test("#705: isIanaTimeZone accepts IANA names and rejects everything else", () => {
  for (const ok of ["UTC", "Etc/GMT+10", "Etc/GMT-14", "Europe/Berlin", "America/Argentina/Buenos_Aires", "Asia/Kolkata", "Australia/Sydney"]) {
    assert.equal(isIanaTimeZone(ok), true, ok);
  }
  for (const bad of [
    "",
    "+05:00",
    "Not/AZone",
    "EST",
    "CET",
    "GMT",
    "PST8PDT",
    "Etc/GMT+13",
    "Etc/GMT+1x",
    "Europe/Berlin'; DROP TABLE x; --",
    "../../etc/passwd",
    "Europe/Berlin ",
    `${"A".repeat(65)}`,
    undefined,
    null,
    42,
  ]) {
    assert.equal(isIanaTimeZone(bad), false, String(bad));
  }
});

test("#705: canonicalTimeZone canonicalises IANA links and rejects ICU-only abbreviations", () => {
  assert.equal(canonicalTimeZone("Europe/Berlin"), "Europe/Berlin");
  assert.equal(canonicalTimeZone("UTC"), "UTC");
  assert.equal(canonicalTimeZone("US/Eastern"), "America/New_York");
  assert.equal(canonicalTimeZone("EST"), null);
  assert.equal(canonicalTimeZone("PST8PDT"), null);
  assert.equal(viewerTimeZone(withHeader("EST")), hostTimeZone(), "abbreviation → host zone");
  assert.equal(viewerTimeZone(withHeader("US/Eastern")), "America/New_York", "link → canonical id");
  assert.throws(() => localDay(0, "EST"), RangeError);
});

test("#705: viewerTimeZone reads the validated header, else falls back to the host zone", () => {
  assert.equal(viewerTimeZone(withHeader(NON_HOST_ZONE)), NON_HOST_ZONE);
  assert.equal(viewerTimeZone(withHeader("  Europe/Berlin  ")), "Europe/Berlin");
  assert.equal(viewerTimeZone(withHeader()), hostTimeZone(), "absent → host zone");
  assert.equal(viewerTimeZone(withHeader("x'); DROP TABLE t;--")), hostTimeZone(), "invalid → host zone");
  assert.equal(viewerTimeZone(withHeader("Mars/Olympus")), hostTimeZone(), "unknown → host zone");
});

test("#705: localDay buckets an instant by the viewer's zone, not the host's", () => {
  // 2026-03-01T11:00Z is still Feb 28 west of the date line (UTC-11) but already Mar 2 at UTC+14.
  const instant = Date.parse("2026-03-01T11:00:00Z");
  assert.equal(localDay(instant, "Pacific/Pago_Pago"), "2026-03-01");
  assert.equal(localDay(Date.parse("2026-03-01T10:00:00Z"), "Pacific/Pago_Pago"), "2026-02-28");
  assert.equal(localDay(instant, "Pacific/Kiritimati"), "2026-03-02");
  assert.equal(localDay("2026-03-01T11:00:00Z", "UTC"), "2026-03-01");
  assert.equal(localDay(new Date(instant), "UTC"), "2026-03-01");
  // The viewer-zone bucket differs from the host-zone bucket for this instant.
  const late = Date.parse("2026-03-01T23:30:00Z");
  assert.notEqual(
    localDay(late, viewerTimeZone(withHeader("Pacific/Kiritimati"))),
    localDay(late, viewerTimeZone(withHeader("Pacific/Pago_Pago"))),
  );
});

test("#705: localDay rejects an invalid instant or zone instead of mis-bucketing", () => {
  assert.throws(() => localDay("not a date", "UTC"), RangeError);
  assert.throws(() => localDay(0, "+05:00"), RangeError);
});

test("#705: validation and formatting share one cached Intl.DateTimeFormat per zone", (t) => {
  const Real = Intl.DateTimeFormat;
  let constructed = 0;
  t.mock.method(Intl, "DateTimeFormat", function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
    constructed++;
    return new Real(...args);
  });
  // A zone no earlier test used, so the cache starts cold for it.
  const zone = "Asia/Kathmandu";
  assert.equal(localDay(Date.UTC(2026, 0, 1, 12), zone), "2026-01-01");
  assert.equal(isIanaTimeZone(zone), true);
  assert.equal(localDay(Date.UTC(2026, 0, 2, 12), zone), "2026-01-02");
  assert.equal(constructed, 1);
});

test("#728: the hot path reuses the memoised zone (no formatter or resolvedOptions per call)", (t) => {
  const zone = "Asia/Kolkata";
  const instants = Array.from({ length: 50 }, (_, i) => Date.UTC(2026, 0, 1) + i * 3_600_000);
  const cold = instants.map((ms) => localDay(ms, zone));
  const Real = Intl.DateTimeFormat;
  let constructed = 0;
  t.mock.method(Intl, "DateTimeFormat", function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
    constructed++;
    return new Real(...args);
  });
  // Take the prototype from a live instance, not `Real.prototype`: under Deno's node:test shim a
  // constructor mock may not be restored, so `Real` can be a wrapper whose own `prototype` lacks
  // `resolvedOptions`. The instance's prototype is always the genuine Intl.DateTimeFormat one.
  const proto: Intl.DateTimeFormat = Object.getPrototypeOf(new Real());
  const resolved = t.mock.method(proto, "resolvedOptions");
  const warm = instants.map((ms) => localDay(ms, zone));
  assert.deepEqual(warm, cold, "cached path yields identical output");
  assert.equal(constructed, 0);
  assert.equal(resolved.mock.callCount(), 0);
});

test("#728: a grammar-valid bogus zone's rejection is memoised (no formatter on repeat)", (t) => {
  const zone = "Bogus/Memoised_Reject";
  assert.equal(canonicalTimeZone(zone), null);
  const Real = Intl.DateTimeFormat;
  let constructed = 0;
  t.mock.method(Intl, "DateTimeFormat", function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
    constructed++;
    return new Real(...args);
  });
  assert.equal(canonicalTimeZone(zone), null);
  assert.equal(isIanaTimeZone(zone), false);
  assert.throws(() => localDay(0, zone), RangeError);
  assert.equal(constructed, 0);
});

test("#728: each localDay call performs exactly one zone-cache lookup", () => {
  localDay(0, "Europe/Berlin");
  const before = zoneCacheLookups();
  for (let i = 0; i < 10; i++) localDay(i * 3_600_000, "Europe/Berlin");
  assert.equal(zoneCacheLookups() - before, 10);
});

test("#728: the zone cache stays bounded under many distinct (hostile) zone names", () => {
  for (const z of Intl.supportedValuesOf("timeZone").slice(0, DAY_FORMATTER_CACHE_MAX * 2)) canonicalTimeZone(z);
  for (let i = 0; i < DAY_FORMATTER_CACHE_MAX * 2; i++) canonicalTimeZone(`Bogus/Zone_${i}`);
  assert.ok(zoneCacheSize() <= DAY_FORMATTER_CACHE_MAX);
  // Evicted zones are rebuilt correctly.
  assert.equal(localDay(Date.UTC(2026, 0, 1, 12), "Asia/Kathmandu"), "2026-01-01");
});

test("#705: Etc/GMT±N zones (omitted by Intl.supportedValuesOf) are accepted for viewer and host", () => {
  assert.equal(canonicalTimeZone("Etc/GMT+10"), "Etc/GMT+10");
  assert.equal(canonicalTimeZone("Etc/UTC"), "UTC");
  assert.equal(viewerTimeZone(withHeader("Etc/GMT+10")), "Etc/GMT+10");
  // 2024-01-01T05:00Z is still 2023-12-31 at UTC-10.
  assert.equal(localDay("2024-01-01T05:00:00Z", viewerTimeZone(withHeader("Etc/GMT+10"))), "2023-12-31");
  // Host fallback under TZ=Etc/GMT+10 must bucket, not throw.
  const script = `import { localDay, viewerTimeZone } from ${JSON.stringify(new URL("./timezone.ts", import.meta.url).href)};
process.stdout.write(viewerTimeZone({ headers: new Headers() }) + " " + localDay("2024-01-01T05:00:00Z", viewerTimeZone({ headers: new Headers() })));`;
  // Spawn `node` explicitly: under `deno test` (urban-deno CI), `process.execPath` is Deno, which rejects these Node-only flags.
  const out = execFileSync("node", ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], {
    env: { ...process.env, TZ: "Etc/GMT+10" },
    encoding: "utf8",
  });
  assert.equal(out, "Etc/GMT+10 2023-12-31");
});

test("#705: a non-IANA host zone (POSIX PST8PDT/EST5EDT) falls back to UTC so localDay never throws", () => {
  // The fallback rule, independent of how the host's ICU resolves a POSIX TZ (#771).
  for (const raw of ["PST8PDT", "EST5EDT", "EST", "+05:00", "", undefined]) assert.equal(hostZoneFrom(raw), "UTC", String(raw));
  assert.equal(hostZoneFrom("America/Los_Angeles"), "America/Los_Angeles");
  assert.equal(hostZoneFrom("US/Eastern"), "America/New_York");
  assert.equal(isIanaTimeZone(hostTimeZone()), true, "in-process host zone is always IANA-acceptable");
  // End to end under a real POSIX TZ: ICU may report it verbatim (→ UTC fallback) or as its IANA link
  // target (tzdb >= 2024b, e.g. macOS) — host-dependent (#771). Assert the host-independent invariant:
  // the host zone is IANA-acceptable, the viewer falls back to it, and localDay buckets without throwing.
  const script = `import { hostTimeZone, localDay, viewerTimeZone } from ${JSON.stringify(new URL("./timezone.ts", import.meta.url).href)};
const z = viewerTimeZone({ headers: new Headers() });
process.stdout.write(JSON.stringify({ host: hostTimeZone(), z, day: localDay("2024-01-01T05:00:00Z", z) }));`;
  const expected: Record<string, ReadonlySet<string>> = {
    PST8PDT: new Set(["UTC", "America/Los_Angeles"]),
    EST5EDT: new Set(["UTC", "America/New_York"]),
  };
  for (const [tz, allowed] of Object.entries(expected)) {
    // Spawn `node` explicitly: under `deno test`, `process.execPath` is Deno, which rejects these Node-only flags.
    const out: unknown = JSON.parse(execFileSync("node", ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], {
      env: { ...process.env, TZ: tz },
      encoding: "utf8",
    }));
    assert.ok(typeof out === "object" && out !== null && "host" in out && "z" in out && "day" in out, `TZ=${tz}`);
    assert.ok(typeof out.host === "string" && allowed.has(out.host), `TZ=${tz}: host ${String(out.host)}`);
    assert.equal(out.z, out.host, `TZ=${tz}`);
    assert.equal(out.day, localDay("2024-01-01T05:00:00Z", out.host), `TZ=${tz}`);
  }
});

test("#705: localDay zero-pads early years and keeps BC days distinct and sortable", () => {
  assert.equal(localDay(Date.parse("0005-01-02T12:00:00Z"), "UTC"), "0005-01-02");
  const ad1 = localDay(Date.parse("0001-06-01T12:00:00Z"), "UTC");
  const bc1 = localDay(Date.parse("0000-06-01T12:00:00Z"), "UTC");
  assert.equal(ad1, "0001-06-01");
  assert.equal(bc1, "0000-06-01");
  assert.equal(localDay(Date.parse("-000001-06-01T12:00:00Z"), "UTC"), "-000001-06-01");
  assert.equal(localDay(Date.parse("+010000-06-01T12:00:00Z"), "UTC"), "+010000-06-01");
  assert.notEqual(ad1, bc1);
  assert.ok(bc1 < ad1);
});
