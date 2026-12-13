/**
 * Secret redaction for the transcript store (nano-ide#683).
 *
 * Every chunk and turn passes through {@link TranscriptStore} before it is persisted,
 * so that is the single choke point where secrets are scrubbed. Each recognised
 * secret is replaced with `[REDACTED:<kind>]`.
 *
 * Two sources of secrets are recognised:
 *  - known secret *shapes* ({@link SECRET_PATTERNS}): GitHub tokens, `sk-…` API keys,
 *    AWS access key ids, JWTs, `Bearer` tokens, PEM private key blocks, and the value
 *    of `NAME=value` assignments whose NAME contains TOKEN/SECRET/PASSWORD/KEY;
 *  - exact *registered* values the host resolved (see {@link SecretRegistry}).
 *
 * The chunk stream is fragmented by transport, so a secret can straddle a chunk
 * boundary. {@link redactAcross} redacts a new chunk together with a carry-over
 * window of the previously stored text, and reports the rewritten carry-over so the
 * store can scrub the part of the secret that was already persisted.
 */

/** The redaction marker for a secret of `kind`. */
export function redactionMarker(kind: string): string {
  return `[REDACTED:${kind}]`;
}

/** The minimum length of a registered secret value; shorter values are ignored (too collision-prone). */
export const MIN_REGISTERED_SECRET_LENGTH = 6;

/** The carry-over window (in UTF-16 code units) of prior text re-scanned with a new chunk. */
export const REDACTION_CARRY_WINDOW = 512;

interface SecretPattern {
  readonly kind: string;
  /** A global regex; the redacted span is capture group `group` (default the whole match). */
  readonly regex: RegExp;
  readonly group?: number;
}

/** Characters that continue a token (no quotes/backslashes, so JSON-encoded chunks stay well-formed). */
const TOKEN_CHARS = "A-Za-z0-9_\\-.+/=~";

/** The known secret shapes. Exported so the test suite iterates the canonical list. */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: "private-key",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[A-Za-z0-9+/=\s\\]*(?:-----END [A-Z ]*PRIVATE KEY-----)?/g,
  },
  { kind: "github-token", regex: /\b(?:gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { kind: "api-key", regex: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { kind: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}/g },
  { kind: "jwt", regex: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g },
  { kind: "bearer", regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/g, group: 1 },
  {
    // The keyword must be a whole `_`-delimited segment of the name, all-upper or
    // all-lower (API_KEY, client_secret, password) — never a substring of an ordinary
    // identifier (monkey, primaryKey, keyboard, tokenizer).
    kind: "env",
    regex: /(?<![A-Za-z0-9_])(?:[A-Za-z0-9]+_)*(?:TOKEN|SECRET|PASSWORD|KEY|token|secret|password|key)(?:_[A-Za-z0-9]+)*=([^\s"'\\[]+)/g,
    group: 1,
  },
];

const REGISTERED_KIND = "registered";

/** A set of exact secret values the host registered (e.g. the credentials a worker resolved). */
export class SecretRegistry {
  readonly #values = new Set<string>();

  /** Register secret values; values shorter than {@link MIN_REGISTERED_SECRET_LENGTH} are ignored. */
  register(values: Iterable<string>): void {
    for (const value of values) {
      if (typeof value === "string" && value.length >= MIN_REGISTERED_SECRET_LENGTH) this.#values.add(value);
    }
  }

  /** The registered values, longest first (so a longer secret wins over a contained shorter one). */
  values(): string[] {
    return [...this.#values].sort((a, b) => b.length - a.length);
  }

  /** The longest registered value's length (0 when empty). */
  get maxLength(): number {
    let max = 0;
    for (const v of this.#values) max = Math.max(max, v.length);
    return max;
  }
}

interface Span {
  start: number;
  end: number;
  kind: string;
}

function findSpans(text: string, registered: readonly string[]): Span[] {
  const spans: Span[] = [];
  for (const { kind, regex, group } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    for (const m of text.matchAll(regex)) {
      const whole = m[0];
      const part = group === undefined ? whole : m[group];
      if (part === undefined || part.length === 0) continue;
      const start = m.index + (group === undefined ? 0 : whole.lastIndexOf(part));
      spans.push({ start, end: start + part.length, kind });
    }
  }
  for (const value of registered) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(value, from);
      if (at < 0) break;
      spans.push({ start: at, end: at + value.length, kind: REGISTERED_KIND });
      from = at + 1;
    }
  }
  return mergeSpans(spans);
}

/** Merge overlapping/adjacent spans; the earliest-starting span names the merged kind. */
function mergeSpans(spans: Span[]): Span[] {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last !== undefined && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

/** Redact a standalone string (no carry-over). */
export function redactText(text: string, registry?: SecretRegistry): string {
  return redactAcross([], text, registry).chunk;
}

const MARKER_AT_END = /\[REDACTED:([a-z-]+)\]$/;

/**
 * Redact `chunk` together with the carry-over `previous` segments (the stored text
 * immediately preceding it, oldest first). A secret wholly inside `chunk` is replaced
 * in place; one that starts in a carry-over segment is replaced there (its marker lands
 * in the segment where it starts) and its remainder is removed from later segments.
 * When the preceding text already ends with a redaction marker, the token that
 * continues it at the start of `chunk` is the secret's tail and is removed too.
 *
 * Returns the redacted chunk and the (possibly rewritten) previous segments.
 */
export function redactAcross(
  previous: readonly string[],
  chunk: string,
  registry?: SecretRegistry,
): { chunk: string; previous: string[] } {
  const segments = [...previous, chunk];
  const combined = segments.join("");
  const tailLength = combined.length - chunk.length;
  const spans = findSpans(combined, registry?.values() ?? []);

  // Continuation of a secret already redacted at the end of the preceding text.
  const prior = combined.slice(0, tailLength);
  const markerMatch = MARKER_AT_END.exec(prior);
  if (markerMatch !== null) {
    const continuation =
      markerMatch[1] === "private-key"
        ? /^[A-Za-z0-9+/=\s\\]*(?:-----END [A-Z ]*PRIVATE KEY-----)?/
        : new RegExp(`^[${TOKEN_CHARS}]*`);
    const len = continuation.exec(chunk)?.[0].length ?? 0;
    if (len > 0) {
      spans.push({ start: tailLength - markerMatch[0].length, end: tailLength + len, kind: markerMatch[1] ?? "env" });
    }
  }
  const merged = mergeSpans(spans);
  if (merged.length === 0) return { chunk, previous: [...previous] };

  // Rebuild each segment: keep its text outside spans; place a span's marker in the
  // segment where the span starts (unless that start is an existing marker we extend).
  const out: string[] = [];
  let segStart = 0;
  for (const seg of segments) {
    const segEnd = segStart + seg.length;
    let pieces = "";
    let cursor = segStart;
    for (const span of merged) {
      if (span.end <= segStart || span.start >= segEnd) continue;
      const s = Math.max(span.start, segStart);
      const e = Math.min(span.end, segEnd);
      pieces += combined.slice(cursor, s);
      if (span.start >= segStart) pieces += redactionMarker(span.kind);
      cursor = e;
    }
    pieces += combined.slice(cursor, segEnd);
    out.push(pieces);
    segStart = segEnd;
  }
  const redactedChunk = out.pop() ?? "";
  return { chunk: redactedChunk, previous: out };
}

/** Deep-redact every string inside a JSON-shaped value. */
export function redactValue(value: unknown, registry?: SecretRegistry): unknown {
  if (typeof value === "string") return redactText(value, registry);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, registry));
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, registry);
    return out;
  }
  return value;
}
