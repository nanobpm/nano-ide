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

/**
 * The hard cap (UTF-16 code units) on how far the carry-over extends past
 * {@link REDACTION_CARRY_WINDOW} to reach the start of the whitespace-free run the new
 * chunk continues, so a long token (a JWT whose shape is only recognisable once its
 * signature arrives) is re-scanned from its start.
 */
export const REDACTION_CARRY_MAX = 64 * 1024;

interface SecretPattern {
  readonly kind: string;
  /** A global regex; the redacted span is capture group `group` (default the whole match). */
  readonly regex: RegExp;
  readonly group?: number;
}

/** Characters that continue a token (no quotes/backslashes, so JSON-encoded chunks stay well-formed). */
const TOKEN_CHARS = "A-Za-z0-9_\\-.+/=~";

/**
 * The start-of-token boundary every shape uses: no word character before it — or a
 * JSON-escaped control character (`\\n`, `\\t`, …), whose escape letter is a word
 * character in a serialized event yet stands for whitespace — or a `\\u00XX`-escaped
 * control character (U+0000–U+001F). The escape is not consumed.
 */
const BOUNDARY = "(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrtbf])|(?<=\\\\u00[01][0-9A-Fa-f]))";

/**
 * A secret-bearing assignment name: TOKEN/SECRET/PASSWORD/KEY as a `_`-delimited segment
 * (API_KEY, client_secret) — or, upper-case, glued to an upper-case/digit prefix
 * (PGPASSWORD, GHTOKEN, APIKEY). A lower-case keyword stays a whole segment, so ordinary
 * identifiers (monkey, primaryKey, keyboard) never match.
 */
const ENV_NAME =
  BOUNDARY +
  "(?:[A-Za-z0-9]*_)*(?:[A-Z0-9]*(?:TOKEN|SECRET|PASSWORD|KEY)|token|secret|password|key)[0-9]*(?:_[A-Za-z0-9]*)*";

/**
 * Each quoted-assignment opener and the value characters it admits (`value`: the whole value run, when not just `body+`): everything up to its
 * own closing delimiter. A backslash escape pair inside the value (`\"`, `\'`, `\\`) is
 * interior and consumed whole, in raw and JSON-escaped text alike (in a JSON-escaped value
 * an escaped raw quote is `\\\"`), so the secret is redacted through its real closing
 * delimiter and a JSON-encoded event stays well-formed.
 */
/**
 * An unquoted assignment value's characters: anything but whitespace, quotes and
 * backslashes, plus interior backslash escape pairs — an escaped backslash or quote
 * (`\\`, `\"`, the JSON-encoded form of a raw `\` or `"`) or a backslash before any
 * other non-whitespace character. A backslash-letter pair such as `\n` is consumed as
 * part of the value: raw text (e.g. `env` output) cannot be told apart from a
 * JSON-escaped event, and in raw text the pair is password data — so the value fails
 * closed (over-redacting past a JSON-escaped newline is safe). A bare quote may be a
 * JSON delimiter and is never consumed.
 */
const UNQUOTED_BODY = '(?:[^\\s"\'\\\\]|\\\\[^\\s\'])';

/**
 * The enclosing-JSON-string delimiter a single-quoted value must not run past, in text
 * that may be a JSON-encoded event: a bare `"` followed by JSON structure that goes on to
 * another value (string, container, number, `true`, `false` or `null`), or closes a container at a structural boundary (`","b":…`, `"}` at the end or before `,` `}` `]`). Any other raw `"` (e.g.
 * `'prefix",tail'`) is value data. Decoded payloads have no enclosing envelope, so they
 * use matching-quote termination only (`null`).
 */
const JSON_STRING_END = '"(?=\\s*(?:[,:]\\s*(?:["{\\[]|-?\\d|(?:true|false|null)\\b)|[}\\]]\\s*(?:[,}\\]]|$)))';

/** The quoted-assignment openers, derived for encoded (`jsonEnd` set) or decoded text. */
function quotedOpeners(jsonEnd: string | null): readonly { readonly open: string; readonly body: string; readonly value?: string }[] {
  const dq = jsonEnd === null ? '"' : `(?!${jsonEnd})"`;
  const sqTerminated = `(?:\\\\\\\\'|\\\\[\\s\\S]|${dq}|[^'"\\\\])+(?=')`;
  return [
    { open: '"', body: '(?:\\\\[\\s\\S]|[^"\\\\])' },
    {
      open: '\\\\"',
      body: '(?:\\\\\\\\(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])|\\\\[^"\\\\\\r\\n]|[^"\\\\\\r\\n])',
    },
    // A JSON-escaped backslash before an apostrophe (`\\'`) is the encoded form of an
    // escaped apostrophe (`\'`): interior, so the value runs to its real closing quote.
    // A terminated value may hold raw double quotes (in encoded text, except the
    // enclosing JSON string's own closing delimiter). An unterminated one stops before
    // any bare `"`. Quoted values run through newlines to their closing delimiter.
    {
      open: "'",
      body: `(?:\\\\\\\\'|\\\\[\\s\\S]|${dq}|[^'"\\\\])`,
      value: `(?:${sqTerminated}|(?:\\\\\\\\'|\\\\[\\s\\S]|[^'"\\\\])+)`,
    },
  ];
}

function secretPatterns(jsonEnd: string | null): readonly SecretPattern[] {
  return [
  {
    kind: "private-key",
    // A backslash is consumed only as an escape pair (`\n`, `\\`) and never before a
    // quote, so an unterminated key cannot split a JSON `\"` escape.
    // The body runs to the END delimiter and includes RFC 1421 header lines
    // (`Proc-Type: 4,ENCRYPTED`, `DEK-Info: AES-128-CBC,…`) of encrypted keys.
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?!-----END)(?:\\[^"]|[A-Za-z0-9+/=\s:,-]))*(?:-----END [A-Z ]*PRIVATE KEY-----)?/g,
  },
  { kind: "github-token", regex: new RegExp(`${BOUNDARY}(?:gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})`, "g") },
  { kind: "api-key", regex: new RegExp(`${BOUNDARY}sk-[A-Za-z0-9_-]{16,}`, "g") },
  { kind: "aws-access-key", regex: new RegExp(`${BOUNDARY}AKIA[0-9A-Z]{16}`, "g") },
  // The payload may be short: an empty claims object `{}` encodes as `e30`.
  { kind: "jwt", regex: new RegExp(`${BOUNDARY}eyJ[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{5,}`, "g") },
  // The separator may be JSON-escaped whitespace (`Bearer\\t…`, `Bearer\\u000b…` in an
  // encoded event) — the same escape classes BOUNDARY accepts.
  { kind: "bearer", regex: new RegExp(`${BOUNDARY}bearer(?:\\s|\\\\[nrtbf]|\\\\u00[01][0-9A-Fa-f])+([A-Za-z0-9._~+/=-]{8,})`, "gi"), group: 1 },
  {
    // The keyword must be a whole `_`-delimited segment of the name, all-upper or
    // all-lower (API_KEY, client_secret, password) — never a substring of an ordinary
    // identifier (monkey, primaryKey, keyboard, tokenizer).
    kind: "env",
    regex: new RegExp(`${ENV_NAME}=(${UNQUOTED_BODY}+)`, "g"),
    group: 1,
  },
  // A quoted assignment value (`PASSWORD="hunter 2"`, `KEY='…'`, JSON-escaped `\"…\"`):
  // the contents are redacted through the *matching* closing delimiter (an apostrophe
  // inside a double-quoted value is part of the secret), the delimiters kept.
  ...quotedOpeners(jsonEnd).map(({ open, body, value }) => ({
    kind: "env",
    regex: new RegExp(`${ENV_NAME}=${open}(${value ?? `${body}+`})`, "g"),
    group: 1,
  })),
  ];
}

/**
 * The known secret shapes for stored chunk text (which may be JSON-encoded events).
 * Exported so the test suite iterates the canonical list.
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = secretPatterns(JSON_STRING_END);

/** The same shapes for a decoded payload string: quoted values end only at their matching quote. */
const DECODED_SECRET_PATTERNS: readonly SecretPattern[] = secretPatterns(null);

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

  /** The longest length of any registered value's stored form (raw or JSON-escaped; 0 when empty). */
  get maxLength(): number {
    let max = 0;
    for (const v of registeredForms([...this.#values])) max = Math.max(max, v.length);
    return max;
  }
}

interface Span {
  start: number;
  end: number;
  kind: string;
  /** The span continues a secret whose marker is in earlier text: emit no marker for it. */
  continued?: boolean;
}

function findSpans(text: string, registered: readonly string[], patterns: readonly SecretPattern[] = SECRET_PATTERNS): Span[] {
  const spans: Span[] = [];
  for (const { kind, regex, group } of patterns) {
    regex.lastIndex = 0;
    for (const m of text.matchAll(regex)) {
      const whole = m[0];
      const part = group === undefined ? whole : m[group];
      if (part === undefined || part.length === 0) continue;
      const start = m.index + (group === undefined ? 0 : whole.lastIndexOf(part));
      spans.push({ start, end: start + part.length, kind });
    }
  }
  const raw = new Set(registered);
  const escaped = new Set(registeredForms(registered).filter((f) => !raw.has(f)));
  for (const value of registeredForms(registered)) {
    // Every generated encoded form (escaped once or nested) is matched whole. A raw
    // form differing from its escaped form may meet JSON-encoded text: its edge
    // quotes (and a trailing backslash) can be the enclosing string's delimiter or an
    // escape's lead, so they are kept — the secret's characters are still redacted.
    const [lead, trail] = escaped.has(value) ? [0, 0] : jsonEdges(value);
    let from = 0;
    for (;;) {
      const at = text.indexOf(value, from);
      if (at < 0) break;
      if (value.length - lead - trail > 0) {
        spans.push({ start: at + lead, end: at + value.length - trail, kind: REGISTERED_KIND });
      }
      from = at + 1;
    }
  }
  return mergeSpans(spans);
}

/**
 * How many edge characters of a raw registered form to keep: every leading and trailing
 * `"` / `\\`, so a span never splits a JSON escape pair (`\"`, `\\`) or an enclosing
 * string delimiter.
 */
function jsonEdges(value: string): [number, number] {
  return [/^["\\]*/.exec(value)?.[0].length ?? 0, /["\\]*$/.exec(value)?.[0].length ?? 0];
}

/**
 * Every form a registered secret can take in stored text: the raw value and its
 * JSON-string-escaped form (chunks are often JSON-encoded events, so a value with a
 * quote, backslash or newline appears escaped). Longest first.
 */
function registeredForms(registered: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const value of registered) {
    // Raw, JSON-escaped, and nested-serialized forms (an object tool result is
    // serialized into `content`, then the event is serialized again).
    let form = value;
    for (let depth = 0; depth < 3; depth++) {
      forms.add(form);
      form = JSON.stringify(form).slice(1, -1);
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * Merge overlapping spans. Merely adjacent spans stay separate so each marker keeps
 * its own kind (and so its own continuation rule); when spans overlap, the span that
 * reaches the merged end names the kind, so the final marker continues correctly.
 */
function mergeSpans(spans: Span[]): Span[] {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last !== undefined && s.start < last.end) {
      if (s.end > last.end) {
        last.end = s.end;
        last.kind = s.kind;
      } else if (s.end === last.end && s.kind === "env") {
        // An assignment value that ends with a token-shaped value keeps the assignment's
        // (wider) continuation rule, exactly as the same text in one chunk would.
        last.kind = "env";
      }
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

/** Redact a standalone string (no carry-over). */
export function redactText(text: string, registry?: SecretRegistry): string {
  return redactCore([], text, registry, [], true, DECODED_SECRET_PATTERNS).chunk;
}

/**
 * How a redacted secret at the end of the stored text may continue into the next chunk,
 * per kind. Kinds whose match is already complete when found — an exact registered
 * value, a fixed-length AWS key id — have no continuation, so text after them is kept.
 * `env` values continue with any character the env pattern itself accepts.
 */
const CONTINUATIONS: Readonly<Record<string, RegExp>> = {
  "private-key": /^(?:(?!-----END)(?:\\[^"]|[A-Za-z0-9+/=\s:,-]))*(?:-----END [A-Z ]*PRIVATE KEY-----)?/,
  "github-token": /^[A-Za-z0-9_]*/,
  "api-key": /^[A-Za-z0-9_-]*/,
  jwt: /^[A-Za-z0-9_.-]*/,
  bearer: new RegExp(`^[${TOKEN_CHARS}]*`),
  env: new RegExp(`^${UNQUOTED_BODY}*`),
};

/**
 * How far `chunk` may continue a registered secret whose start is already redacted.
 * A marker of *any* kind can hide the start of a registered value (a shorter registered
 * prefix, or a built-in shape such as a GitHub token that is itself the value's prefix),
 * and earlier appends may already have consumed part of the remainder — that progress
 * is not recoverable from the redacted text. So this fails closed: if `chunk` starts
 * with any proper suffix of a registered form (or is itself a prefix of one), that part
 * is treated as the secret's tail — subject to a minimum overlap after non-registered markers.
 */
function registeredContinuation(chunk: string, registered: readonly string[], afterKind: string, lead = ""): number {
  if (chunk.length === 0) return 0;
  // After a registered marker the hidden text is itself part of a registered value, so any
  // overlap is the secret's tail (fail closed). After another kind's marker the link to a
  // registered value is only inferred, so a short coincidental overlap (the `f` of `foo`)
  // is benign text and must survive: require a non-trivial overlap.
  // `lead` is stored text already between the marker and `chunk`: it must itself be the
  // start of the secret's remainder, and only the part of the match past it is returned.
  const minOverlap = afterKind === REGISTERED_KIND ? 1 : MIN_REGISTERED_SECRET_LENGTH;
  const text = lead + chunk;
  let len = 0;
  for (const form of registeredForms(registered)) {
    for (let k = 1; k < form.length; k++) {
      const rest = form.slice(k);
      if (rest.length <= len) break; // shorter suffixes cannot extend the match
      if (rest.length < minOverlap) break;
      if (!rest.startsWith(lead) || rest.length <= lead.length) continue;
      if (text.startsWith(rest)) len = Math.max(len, rest.length);
      else if (text.length >= minOverlap && rest.startsWith(text)) len = Math.max(len, text.length);
    }
  }
  return Math.max(0, len - lead.length);
}

/**
 * A quoted assignment's value continues, through whitespace, up to its own closing
 * delimiter — derived from {@link quotedOpeners} (encoded-text rules) so the whole-text and split rules agree.
 * Ordered so the JSON-escaped opener (`=\"`) is tried before the raw `"` one.
 */
const QUOTED_CONTINUATIONS = [...quotedOpeners(JSON_STRING_END)]
  .sort((a, b) => b.open.length - a.open.length)
  .map(({ open, body }) => ({ opener: new RegExp(`=${open}$`), continuation: new RegExp(`^${body}*`) }));

/** A marker ending the text, with any pending (unfinished) backslash escape after it. */
const MARKER_AT_END = /\[REDACTED:([a-z-]+)\](\\*)$/;

/** The last redaction marker in a text, with any text after it. */
const LAST_MARKER = /\[REDACTED:([a-z-]+)\](?![\s\S]*\[REDACTED:)([\s\S]*)$/;

/**
 * Redact `chunk` together with the carry-over `previous` segments (the stored text
 * immediately preceding it, oldest first). A secret wholly inside `chunk` is replaced
 * in place; one that starts in a carry-over segment is replaced there (its marker lands
 * in the segment where it starts) and its remainder is removed from later segments.
 * When the preceding text already ends with a redaction marker, the token that
 * continues it at the start of `chunk` is the secret's tail and is removed too.
 *
 * This is the *fallback* for already-redacted carry-over (e.g. after a restart): the
 * continuation of a marker must be inferred, failing closed. When the raw carry-over is
 * available, {@link redactRaw} redacts exactly as if the text arrived in one chunk.
 *
 * Returns the redacted chunk, the (possibly rewritten) previous segments and every
 * redacted span (in the coordinates of the joined input).
 */
export function redactAcross(
  previous: readonly string[],
  chunk: string,
  registry?: SecretRegistry,
): { chunk: string; previous: string[]; spans: RedactionSpan[] } {
  return redactCore(previous, chunk, registry, [], true);
}

/** A redacted range, in the coordinates of the raw text it was found in. */
export interface RedactionSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: string;
  /** The span continues a secret whose marker is in earlier text: emit no marker for it. */
  readonly continued?: boolean;
}

/**
 * Redact `chunk` together with the *raw* (unredacted) carry-over `previous` segments.
 * Spans are found in the raw text, so a split secret is redacted exactly like the same
 * text in one chunk — no continuation guessing. `held` are spans already redacted in
 * this raw text (coordinates relative to the start of `previous`; a span may start
 * before it), re-applied so redaction is monotonic as context slides out of the window.
 *
 * `inferContinuation` is for a carry-over whose oldest segments are only available
 * redacted (see {@link redactAcross}).
 *
 * Returns the redacted chunk, the rewritten previous segments and every span (in the
 * same coordinates) for the caller to hold for the next append.
 */
export function redactRaw(
  previous: readonly string[],
  chunk: string,
  registry: SecretRegistry | undefined,
  held: readonly RedactionSpan[],
  inferContinuation = false,
): { chunk: string; previous: string[]; spans: RedactionSpan[] } {
  return redactCore(previous, chunk, registry, held, inferContinuation);
}

function redactCore(
  previous: readonly string[],
  chunk: string,
  registry: SecretRegistry | undefined,
  held: readonly RedactionSpan[],
  inferContinuation: boolean,
  patterns: readonly SecretPattern[] = SECRET_PATTERNS,
): { chunk: string; previous: string[]; spans: RedactionSpan[] } {
  const segments = [...previous, chunk];
  const combined = segments.join("");
  const tailLength = combined.length - chunk.length;
  const spans = [...findSpans(combined, registry?.values() ?? [], patterns), ...held.map((h) => ({ ...h }))];

  // Continuation of a secret already redacted at the end of the preceding text.
  const prior = combined.slice(0, tailLength);
  const markerMatch = inferContinuation ? MARKER_AT_END.exec(prior) : null;
  if (markerMatch !== null) {
    const kind = markerMatch[1] ?? "";
    // A backslash stored after the marker is an escape the chunk completes (`\` + `"`):
    // the continuation is matched from it, so an escaped quote stays interior.
    const lead = markerMatch[2] ?? "";
    const before = prior.slice(0, prior.length - markerMatch[0].length);
    const quoted = kind === "env" ? QUOTED_CONTINUATIONS.find(({ opener }) => opener.test(before)) : undefined;
    const continuation = quoted?.continuation ?? CONTINUATIONS[kind];
    const matched = continuation === undefined ? 0 : (continuation.exec(lead + chunk)?.[0].length ?? 0);
    const len = Math.max(
      registeredContinuation(chunk, registry?.values() ?? [], kind, lead),
      matched > lead.length ? matched - lead.length : 0,
    );
    if (len > 0) {
      spans.push({ start: tailLength - markerMatch[0].length, end: tailLength + len, kind: markerMatch[1] ?? "env" });
    }
  }
  // A registered secret whose start is hidden by an earlier marker and whose middle is
  // already stored after it (`[REDACTED:github-token]:private-` then `suffix`): the stored
  // middle and the chunk's tail are both part of the secret, so both are removed.
  const lastMarker = inferContinuation && markerMatch === null ? LAST_MARKER.exec(prior) : null;
  if (lastMarker !== null) {
    const lead = lastMarker[2] ?? "";
    const len = registeredContinuation(chunk, registry?.values() ?? [], lastMarker[1] ?? "", lead);
    if (len > 0) {
      spans.push({ start: tailLength - lead.length, end: tailLength + len, kind: lastMarker[1] ?? "", continued: true });
    }
  }
  const merged = mergeSpans(spans);
  if (merged.length === 0) return { chunk, previous: [...previous], spans: [] };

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
      if (span.start >= segStart && span.continued !== true) pieces += redactionMarker(span.kind);
      cursor = e;
    }
    pieces += combined.slice(cursor, segEnd);
    out.push(pieces);
    segStart = segEnd;
  }
  const redactedChunk = out.pop() ?? "";
  return { chunk: redactedChunk, previous: out, spans: merged };
}

/**
 * Deep-redact every string inside a JSON value — property names as well as values.
 * Callers must pass the value's *JSON representation* (a JSON serialise-then-parse round trip)
 * so `toJSON()`, boxed strings and class instances cannot emit unscanned text at
 * serialisation time. Output objects are null-prototype, so a `__proto__` key stays
 * an own property. When two keys redact to the same name the later one is kept under
 * a numbered suffix (`<key>#2`, `#3`, … — the first free name in insertion order),
 * so no value is silently dropped. Suffixed names are order-dependent and may coincide
 * with a literal input key spelt the same way; the suffix loop then moves on, so
 * values are never overwritten, but readers must not infer provenance from the suffix.
 */
export function redactValue(value: unknown, registry?: SecretRegistry): unknown {
  if (typeof value === "string") return redactText(value, registry);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, registry));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      let key = redactText(k, registry);
      for (let n = 2; Object.hasOwn(out, key); n++) key = `${redactText(k, registry)}#${n}`;
      out[key] = redactValue(v, registry);
    }
    return out;
  }
  return value;
}
