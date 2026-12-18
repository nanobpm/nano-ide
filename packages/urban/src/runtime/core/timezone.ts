// The viewer's IANA timezone, carried from the browser page runtime to the server (issue #705).
//
// Page datasources and app operations run server-side in the host process zone (`process.env.TZ`),
// so anything that buckets by calendar day (a "merged per day" chart) is off by a day for a viewer
// whose browser zone differs from the host's. The browser runtime sends
// `Intl.DateTimeFormat().resolvedOptions().timeZone` in the `x-nano-timezone` header on every app
// request it makes; this module is the single server-side reader of that header.
//
// SECURITY: the header is untrusted client input. It is accepted ONLY when it names a zone that
// `Intl` recognises and matches the IANA name grammar; anything else falls back to the host zone.
// Never interpolate it into SQL — pass it as a bound `?` parameter, or (since SQLite has no zone
// database) bucket in JS with `localDay`.

/** The request header the browser page runtime sets to the viewer's IANA timezone. Lowercase, so
 *  it compares equal to what `Headers` reports. The browser runtime hard-codes the same literal; a
 *  drift test (runtime.browser.test.ts) pins the two together. */
export const VIEWER_TIMEZONE_HEADER = "x-nano-timezone";

// IANA zone names: `Area/Location[/Sub]` segments of letters, digits, `_`, `+`, `-` (e.g.
// `America/Argentina/Buenos_Aires`, `Etc/GMT+10`), plus the bare `UTC`/`GMT`-style names. Bounded
// length, so a hostile header can never reach Intl with megabytes of input.
const IANA_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

/** True when `value` is an IANA timezone name the runtime's Intl database recognises. Rejects
 *  UTC-offset strings (`+05:00`), which Intl also accepts but which are not IANA names. */
export function isIanaTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  if (!IANA_NAME.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The host process zone — the fallback when the viewer's zone is absent or invalid. */
export function hostTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The validated viewer timezone carried by `req` (its `x-nano-timezone` header), else the host
 *  zone. Always returns an IANA name safe to bind as a query parameter or hand to `Intl`. */
export function viewerTimeZone(req: { headers: Headers }): string {
  const raw = req.headers.get(VIEWER_TIMEZONE_HEADER)?.trim();
  return isIanaTimeZone(raw) ? raw : hostTimeZone();
}

/** The calendar day (`YYYY-MM-DD`) an instant falls on in `timeZone` — the day-bucket key for a
 *  per-day derivation. Accepts epoch milliseconds, an ISO string, or a Date. Throws on an invalid
 *  instant or zone, so a bad row never silently lands in a wrong bucket. */
export function localDay(instant: number | string | Date, timeZone: string): string {
  const d = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(d.getTime())) throw new RangeError(`localDay: invalid instant ${String(instant)}`);
  if (!isIanaTimeZone(timeZone)) throw new RangeError(`localDay: invalid IANA timezone ${timeZone}`);
  // en-CA formats as YYYY-MM-DD; assemble from parts so the shape never depends on locale data.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
