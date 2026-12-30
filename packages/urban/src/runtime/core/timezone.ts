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

/** The canonical zone ids accepted downstream: Intl's supported list plus `UTC` (which the list
 *  omits). Anything forwarded to SQL timezone functions is one of these. */
let canonicalZones: ReadonlySet<string> | undefined;
function canonicalZoneSet(): ReadonlySet<string> {
  canonicalZones ??= new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
  return canonicalZones;
}

/** The canonical IANA zone id for `value`, or `null` when it is not an acceptable IANA zone.
 *  Requires an `Area/Location` name (or exactly `UTC`), so ICU-only abbreviations and POSIX-style
 *  aliases (`EST`, `CET`, `PST8PDT`) and UTC offsets (`+05:00`) are rejected even though Intl
 *  accepts them. Links (`Asia/Kolkata`, `US/Eastern`) are canonicalised to the id Intl resolves
 *  them to, which must be in `Intl.supportedValuesOf('timeZone')` or an `Etc/GMT±N` fixed-offset zone. */
export function canonicalTimeZone(value: unknown): string | null {
  return checkedZoneEntry(value).canonical;
}

/** The single grammar-checked accessor: the memoised entry for `value`, or REJECTED without
 *  touching the cache when it fails the length/IANA grammar. Validation and formatting both go
 *  through here, so a `localDay` call performs exactly one cache lookup. */
function checkedZoneEntry(value: unknown): ZoneEntry {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return REJECTED;
  if (value !== "UTC" && !(IANA_NAME.test(value) && value.includes("/"))) return REJECTED;
  return zoneEntry(value);
}

// The IANA `Etc/GMT±N` fixed-offset zones are canonical tzdb ids (and valid PostgreSQL zone names)
// but `Intl.supportedValuesOf('timeZone')` omits them, so they are admitted by shape after Intl has
// resolved them. Intl itself rejects out-of-range offsets (`Etc/GMT+13`), so this never widens past
// real zones.
const ETC_OFFSET_ZONE = /^Etc\/GMT[+-]\d{1,2}$/;

/** True when `value` is an IANA timezone name accepted by `canonicalTimeZone`. */
export function isIanaTimeZone(value: unknown): value is string {
  return canonicalTimeZone(value) !== null;
}

/** Max distinct zones whose formatter is kept; the oldest entry is evicted beyond this. */
export const DAY_FORMATTER_CACHE_MAX = 64;
/** A memoised zone: its day formatter and canonical id (both `null` when the zone is rejected). */
interface ZoneEntry {
  readonly fmt: Intl.DateTimeFormat | null;
  readonly canonical: string | null;
}
const zoneEntries = new Map<string, ZoneEntry>();
const REJECTED: ZoneEntry = { fmt: null, canonical: null };

/** The number of zones currently memoised (for the bounded-cache regression guard). */
export function zoneCacheSize(): number {
  return zoneEntries.size;
}

let zoneLookups = 0;
/** Total zone-cache lookups so far (for the single-lookup hot-path regression guard). */
export function zoneCacheLookups(): number {
  return zoneLookups;
}

/** The validated `YYYY-MM-DD` day formatter and canonical id for `zone`, built and validated once
 *  per zone through a bounded insertion-ordered cache, so per-row `localDay` bucketing pays one
 *  Map lookup instead of constructing Intl formatters. Callers must have checked the IANA grammar
 *  and length first, so the cache keys stay bounded; the size cap bounds hostile header churn. */
function zoneEntry(zone: string): ZoneEntry {
  zoneLookups++;
  const hit = zoneEntries.get(zone);
  if (hit !== undefined) return hit;
  let entry: ZoneEntry = REJECTED;
  try {
    // en-CA formats as YYYY-MM-DD; localDay assembles from parts so the shape never depends on locale data.
    const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: zone, era: "short", year: "numeric", month: "2-digit", day: "2-digit" });
    const canonical = fmt.resolvedOptions().timeZone;
    if (canonicalZoneSet().has(canonical) || ETC_OFFSET_ZONE.test(canonical)) entry = { fmt, canonical };
  } catch {
    // Intl rejects the zone: memoise the rejection too.
  }
  if (zoneEntries.size >= DAY_FORMATTER_CACHE_MAX) {
    const oldest = zoneEntries.keys().next().value;
    if (oldest !== undefined) zoneEntries.delete(oldest);
  }
  zoneEntries.set(zone, entry);
  return entry;
}

/** The host process zone — the fallback when the viewer's zone is absent or invalid. Validated
 *  like a viewer zone: a host configured with a non-IANA zone (POSIX `PST8PDT`, `EST5EDT`) would
 *  otherwise leak an id `localDay` rejects, so it degrades to `UTC`. */
export function hostTimeZone(): string {
  return hostZoneFrom(new Intl.DateTimeFormat().resolvedOptions().timeZone);
}

/** The host-zone fallback rule as a pure function of the zone ICU reports for the host. Whether ICU
 *  reports a POSIX `TZ` (`PST8PDT`) verbatim or resolves it to an IANA link target
 *  (`America/Los_Angeles`, tzdb >= 2024b) varies by host ICU/tzdata, so the rule is tested here,
 *  independent of the host. */
export function hostZoneFrom(reported: unknown): string {
  return canonicalTimeZone(reported) ?? "UTC";
}

/** The validated viewer timezone carried by `req` (its `x-nano-timezone` header), else the host
 *  zone. Always returns a canonical IANA id safe to bind as a query parameter or hand to `Intl`. */
export function viewerTimeZone(req: { headers: Headers }): string {
  return canonicalTimeZone(req.headers.get(VIEWER_TIMEZONE_HEADER)?.trim()) ?? hostTimeZone();
}

/** The calendar day (`YYYY-MM-DD`; ISO extended `±YYYYYY-MM-DD` outside years 0000-9999) an instant falls on in `timeZone` — the day-bucket key for a
 *  per-day derivation. Accepts epoch milliseconds, an ISO string, or a Date. Throws on an invalid
 *  instant or zone, so a bad row never silently lands in a wrong bucket. */
export function localDay(instant: number | string | Date, timeZone: string): string {
  const d = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(d.getTime())) throw new RangeError(`localDay: invalid instant ${String(instant)}`);
  const fmt = checkedZoneEntry(timeZone).fmt;
  if (fmt === null) throw new RangeError(`localDay: invalid IANA timezone ${timeZone}`);
  const parts = fmt.formatToParts(d);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  // Astronomical year (1 BC = 0, 2 BC = -1), zero-padded to 4 digits, or an ISO 8601 extended
  // signed 6-digit year outside 0000-9999, so distinct days give distinct, sortable keys.
  const eraYear = Number(get("year"));
  const year = get("era").startsWith("B") ? 1 - eraYear : eraYear;
  const yyyy =
    year >= 0 && year <= 9999 ? String(year).padStart(4, "0") : `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(6, "0")}`;
  return `${yyyy}-${get("month")}-${get("day")}`;
}
