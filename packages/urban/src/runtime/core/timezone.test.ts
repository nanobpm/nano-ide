import { test } from "node:test";
import assert from "node:assert/strict";
import { VIEWER_TIMEZONE_HEADER, hostTimeZone, isIanaTimeZone, localDay, viewerTimeZone } from "./timezone.ts";

// A zone guaranteed to differ from the host's, so the test proves the viewer zone — not the host
// zone — drives the bucket (UTC+14 vs UTC-11 are a whole calendar day apart).
const NON_HOST_ZONE = hostTimeZone() === "Pacific/Kiritimati" ? "Pacific/Pago_Pago" : "Pacific/Kiritimati";

const withHeader = (value?: string): { headers: Headers } => ({
  headers: new Headers(value === undefined ? {} : { [VIEWER_TIMEZONE_HEADER]: value }),
});

test("#705: isIanaTimeZone accepts IANA names and rejects everything else", () => {
  for (const ok of ["UTC", "Europe/Berlin", "America/Argentina/Buenos_Aires", "Etc/GMT+10", "Australia/Sydney"]) {
    assert.equal(isIanaTimeZone(ok), true, ok);
  }
  for (const bad of [
    "",
    "+05:00",
    "Not/AZone",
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
