/**
 * The transcript store — S6's retention-by-lifecycle durable layer over the app
 * DataLayer.
 *
 * The S5 relay ({@link https://npmjs.com/package/@nanobpm/agentic-relay | ReplayRing})
 * keeps a *bounded* in-memory resume window per live stream. S6 layers a *durable*
 * transcript on top, with retention differentiated by the stream's lifecycle:
 *
 *  - **ephemeral** — a short run (e.g. one job). Its ring is flushed to a durable
 *    transcript on job completion ({@link TranscriptStore.flush}); the completed
 *    transcript is readable ({@link TranscriptStore.read}) and ages out only on an
 *    explicit retention sweep ({@link TranscriptStore.sweep}) — never while a
 *    consumer might still fetch it.
 *  - **long-lived** — a durable stream that outlives any single ring. Chunks are
 *    recorded incrementally ({@link TranscriptStore.record}); a reconnecting
 *    consumer reattaches from an offset ({@link TranscriptStore.since}); a rolling
 *    retention window is applied by {@link TranscriptStore.truncateBefore}, after
 *    which a reattach before the truncation point reports a `gap` (exactly the S5
 *    ring's resume-from-offset contract, now over durable storage).
 *
 * The store speaks only the tiny synchronous SQLite subset the runtime exposes
 * ({@link SqliteDb}), so it works against any app DataLayer source without pulling
 * in the whole runtime.
 */
import {
  TRANSCRIPT_CHUNK_TABLE,
  TRANSCRIPT_SCHEMA_SQL,
  TRANSCRIPT_STREAM_TABLE,
  TRANSCRIPT_TURN_SCHEMA_SQL,
  TRANSCRIPT_TURN_TABLE,
} from "./schema.ts";
import {
  REDACTION_CARRY_MAX,
  REDACTION_CARRY_WINDOW,
  type RedactionSpan,
  SecretRegistry,
  redactRaw,
  redactText,
  redactValue,
} from "./redact.ts";

/**
 * The minimal synchronous SQLite handle the store needs — structurally the same
 * surface the Urban runtime's DataLayer exposes (`host.openSqlite`). Kept local
 * so the store depends on a shape, not on the runtime package. (Identical to the
 * S2 presence store's `SqliteDb`.)
 */
export interface SqliteDb {
  /** Execute one or more statements with no result (DDL, migrations). */
  exec(sql: string): void;
  /** Run a parameterised statement, returning the changed-row count. */
  run(sql: string, params?: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  /** Run a parameterised query, returning all rows as plain objects. */
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[];
}

/** A monotonic wall clock, injectable for deterministic tests. */
export interface Clock {
  now(): number;
}

/** The default clock: `Date.now()`. */
export const systemClock: Clock = { now: () => Date.now() };

/**
 * A stream's retention lifecycle. `ephemeral` transcripts are flushed once on job
 * completion and retained until a retention sweep; `long-lived` transcripts grow
 * incrementally and are bounded by a rolling offset window.
 */
export type TranscriptLifecycle = "ephemeral" | "long-lived";

/** A stream's transcript status. */
export type TranscriptStatus = "open" | "completed";

/** A single durable transcript chunk and the offset it was assigned. */
export interface TranscriptChunk {
  readonly offset: number;
  readonly chunk: string;
}

/**
 * A structured turn's author role — the additive turn-structured view's parity
 * with Camunda `AgentHistoryRole` (issue #475). One pass through the agent loop
 * (model reasons → selects tools → evaluates results) is recorded as one or more
 * role-tagged turns sharing a `loopIteration`.
 */
export type TranscriptTurnRole = "USER" | "ASSISTANT" | "TOOL_RESULT" | "CONFIGURATION" | "UNSPECIFIED";

/** Parity with Camunda `AgentHistoryContentType`: the type of a content block. */
export type TranscriptContentType = "TEXT" | "DOCUMENT" | "OBJECT" | "UNSPECIFIED";

const TURN_ROLES: readonly TranscriptTurnRole[] = [
  "USER",
  "ASSISTANT",
  "TOOL_RESULT",
  "CONFIGURATION",
  "UNSPECIFIED",
];
const CONTENT_TYPES: readonly TranscriptContentType[] = ["TEXT", "DOCUMENT", "OBJECT", "UNSPECIFIED"];

/**
 * A single typed content block in a turn's message, mirroring Camunda's
 * `AgentHistoryMessageContentValue`. Exactly one payload is populated per the
 * `contentType`: `text` for TEXT, `documentReference` for DOCUMENT, `object`
 * (any JSON value) for OBJECT.
 */
export interface TranscriptContentBlock {
  readonly contentType: TranscriptContentType;
  /** Text payload; populated when `contentType` is TEXT. */
  readonly text?: string;
  /** Document reference; populated when `contentType` is DOCUMENT. */
  readonly documentReference?: string;
  /** JSON value payload; populated when `contentType` is OBJECT (any JSON type). */
  readonly object?: unknown;
}

/**
 * A tool call embedded in a turn, mirroring Camunda's
 * `AgentHistoryEmbeddedToolCallValue`: `toolCallId`, `toolName`, the tool task's
 * `elementId`, and the `arguments` passed to it.
 */
export interface TranscriptToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly elementId?: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/**
 * Per-turn metrics, mirroring Camunda's `AgentHistoryMetricsValue`: the token
 * counts consumed/produced by the turn's LLM call and its wall-clock duration.
 */
export interface TranscriptTurnMetrics {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokenCount: number;
  readonly cacheCreationTokenCount: number;
  readonly cacheReadTokenCount: number;
  readonly durationMs: number;
}

/**
 * A structured transcript turn — the additive Camunda `AgentHistoryRecordValue`
 * parity view (issue #475). `sequence` is the stream-local append order and the
 * idempotency key (mirroring a chunk's `offset`); `loopIteration` is the
 * agent-loop turn counter carried as data (several role-split turns can share one
 * iteration). Recording turns never touches the raw chunk stream.
 */
export interface TranscriptTurn {
  /** Stream-local append order + idempotency key (like a chunk's `offset`). */
  readonly sequence: number;
  /** The agent-loop turn counter (Camunda `loopIteration`). */
  readonly loopIteration: number;
  readonly role: TranscriptTurnRole;
  readonly content: readonly TranscriptContentBlock[];
  readonly toolCalls: readonly TranscriptToolCall[];
  /** Per-turn metrics; undefined when the worker reported none for this turn. */
  readonly metrics?: TranscriptTurnMetrics;
  /** Epoch-millis timestamp the turn was produced; undefined when unreported. */
  readonly producedAt?: number;
}

/** Per-stream transcript metadata. */
export interface TranscriptStream {
  readonly stream: string;
  readonly lifecycle: TranscriptLifecycle;
  readonly status: TranscriptStatus;
  /** When the stream was first opened, ISO-8601. */
  readonly createdAt: string;
  /** When an ephemeral run was flushed & completed, ISO-8601 (undefined while open). */
  readonly completedAt?: string;
  /** The oldest retained offset, or undefined when the transcript is empty. */
  readonly firstOffset?: number;
  /** One past the highest offset ever recorded (the resume high-water mark). */
  readonly nextOffset: number;
  /**
   * Total UTF-8 byte size of the currently *retained* chunk payloads — the sum of
   * `utf8ByteLength(chunk)` over exactly the chunks {@link TranscriptStore.read}
   * would return. Tracks the retained window (drops on eviction / sweep), so a
   * consumer can render a per-stream size without reading the payloads back.
   */
  readonly byteLength: number;
  /**
   * Count of currently *retained* chunks — `read(stream).length`. Because
   * retention evicts the head and `nextOffset` is a high-water mark (not a count),
   * this cannot be derived from the offset window and is tracked from the chunks.
   */
  readonly chunkCount: number;
}

/**
 * The result of a {@link TranscriptStore.since} reattach query — the same shape
 * the S5 {@link ReplayRing.since} returns, now served from durable storage.
 */
export interface TranscriptSlice {
  /** The retained chunks with `offset >= from`, in offset order. */
  readonly entries: readonly TranscriptChunk[];
  /**
   * `true` when `from` predates the oldest retained offset: chunks the consumer
   * asked for were already dropped by retention (rolling window / expiry), so the
   * replay is a best-effort resume, not gap-free from `from`.
   */
  readonly gap: boolean;
  /** One past the highest recorded offset (where the live stream continues). */
  readonly nextOffset: number;
}

/**
 * The minimal resume-from-offset source a {@link TranscriptStore.flush} reads.
 * The S5 {@link ReplayRing} satisfies this structurally (`since(0).entries` is the
 * whole retained window; `nextOffset` is its high-water mark), so the store can
 * flush a real relay ring without a compile dependency on the relay package.
 */
export interface TranscriptRing {
  since(from: number): { readonly entries: readonly TranscriptChunk[] };
  readonly nextOffset: number;
}

export interface TranscriptStoreOptions {
  /**
   * How long a *completed ephemeral* transcript is retained after its
   * `completed_at` before {@link TranscriptStore.sweep} may drop it, in ms.
   * Default 86_400_000 (24h). Long-lived streams are never time-swept.
   */
  ephemeralRetentionMs?: number;
  /** Injectable clock for deterministic tests. Default {@link systemClock}. */
  clock?: Clock;
  /**
   * Exact secret values to redact from everything persisted (in addition to the
   * built-in secret shapes). More can be added later via {@link TranscriptStore.registerSecrets}.
   */
  secrets?: Iterable<string>;
  /**
   * Retention sweeper started by the constructor, so an idle store still retires expired
   * ephemeral transcripts at rest without a host call. Default: on, at the default
   * interval of {@link TranscriptStore.startRetentionSweeper}. `false` disables it (the
   * host then owns scheduling); a number sets the interval in ms. Stop it with
   * {@link TranscriptStore.close}.
   */
  retentionSweep?: boolean | number;
  /** Receives an error thrown by the automatic retention sweep (default: ignored). */
  onSweepError?: (error: unknown) => void;
}

const DEFAULT_EPHEMERAL_RETENTION_MS = 86_400_000;

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * A recordable offset must be a non-negative safe integer that still leaves room
 * for its successor: `#refreshWindow` derives `next_offset = maxOffset + 1`, so an
 * offset of `Number.MAX_SAFE_INTEGER` would make `next_offset` a non-safe integer
 * and break the resume contract (`since()` rejects non-safe integers). Cap one
 * below the safe-integer ceiling.
 */
function isRecordableOffset(value: unknown): value is number {
  return isNonNegInt(value) && value < Number.MAX_SAFE_INTEGER;
}

/** The raw stream metadata row shape (snake_case columns) as read from SQLite. */
interface DbStreamRow {
  stream: string;
  lifecycle: string;
  status: string;
  created_at: string;
  completed_at: string | null;
  first_offset: number | null;
  next_offset: number;
  byte_length: number;
  chunk_count: number;
}

/** The raw chunk row shape as read from SQLite. */
interface DbChunkRow {
  chunk_offset: number;
  chunk: string;
}

/** The raw turn row shape (snake_case columns) as read from SQLite. */
interface DbTurnRow {
  turn_sequence: number;
  loop_iteration: number;
  role: string;
  content: string;
  tool_calls: string;
  metrics: string | null;
  produced_at: number | null;
}

function toLifecycle(value: string): TranscriptLifecycle {
  if (value === "ephemeral" || value === "long-lived") return value;
  throw new TranscriptCorruptionError(`invalid transcript lifecycle in DB: ${JSON.stringify(value)}`);
}

function toStatus(value: string): TranscriptStatus {
  if (value === "open" || value === "completed") return value;
  throw new TranscriptCorruptionError(`invalid transcript status in DB: ${JSON.stringify(value)}`);
}

/**
 * The per-stream metadata projection: every stream column plus the two retained-window
 * aggregates computed over the chunk table. `byte_length` is the summed UTF-8 byte size
 * of the retained chunk payloads (`length(CAST(chunk AS BLOB))` is the UTF-8 byte count,
 * matching {@link utf8ByteLength}); `chunk_count` is the retained chunk count. Both are
 * scoped to the joined `stream`, so they reflect exactly the chunks {@link TranscriptStore.read}
 * would return and shrink as retention evicts the head — the app "past sessions" list can
 * render per-row size/count without reading every payload back (nano-workforce#233). Computed
 * on read (not stored columns) so the drift-guarded canonical schema stays untouched.
 *
 * Both aggregates come from a single grouped {@link streamMetadataFrom} LEFT JOIN rather
 * than two correlated subqueries, so the chunk table is scanned once per query (not twice
 * per stream). The `COALESCE(..., 0)` keeps streams with no retained chunks at zero, since
 * the LEFT JOIN yields `NULL` aggregates for them.
 */
const STREAM_METADATA_SELECT = `s.*,
    COALESCE(agg.byte_length, 0) AS byte_length,
    COALESCE(agg.chunk_count, 0) AS chunk_count`;

/**
 * The `FROM` clause pairing the stream table with a single grouped aggregate of its chunks,
 * feeding {@link STREAM_METADATA_SELECT}. One `GROUP BY` pass computes both the summed UTF-8
 * byte size and the retained chunk count per stream.
 *
 * `chunkFilter` scopes the aggregate subquery. `list()` leaves it empty and groups every
 * stream's chunks in one scan ({@link STREAM_METADATA_FROM_ALL}); `get()` passes
 * `WHERE c.stream = ?` ({@link STREAM_METADATA_FROM_ONE}) so a single-stream lookup only
 * aggregates that stream's chunks via the `(stream, chunk_offset)` primary key, instead of
 * grouping the entire chunk table just to keep one row after the outer `WHERE s.stream = ?`.
 */
const streamMetadataFrom = (chunkFilter: string): string => `${TRANSCRIPT_STREAM_TABLE} s
    LEFT JOIN (SELECT c.stream AS stream,
                      SUM(length(CAST(c.chunk AS BLOB))) AS byte_length,
                      COUNT(*) AS chunk_count
                 FROM ${TRANSCRIPT_CHUNK_TABLE} c${chunkFilter}
                GROUP BY c.stream) agg ON agg.stream = s.stream`;

/** `list()` variant: aggregate every stream's chunks in one grouped scan. */
const STREAM_METADATA_FROM_ALL = streamMetadataFrom("");

/** `get()` variant: aggregate only the requested stream's chunks (bound `stream = ?`). */
const STREAM_METADATA_FROM_ONE = streamMetadataFrom("\n                WHERE c.stream = ?");

function toStream(row: DbStreamRow): TranscriptStream {
  const out: {
    stream: string;
    lifecycle: TranscriptLifecycle;
    status: TranscriptStatus;
    createdAt: string;
    completedAt?: string;
    firstOffset?: number;
    nextOffset: number;
    byteLength: number;
    chunkCount: number;
  } = {
    stream: row.stream,
    lifecycle: toLifecycle(row.lifecycle),
    status: toStatus(row.status),
    createdAt: row.created_at,
    nextOffset: row.next_offset,
    byteLength: row.byte_length,
    chunkCount: row.chunk_count,
  };
  if (row.completed_at !== null) out.completedAt = row.completed_at;
  if (row.first_offset !== null) out.firstOffset = row.first_offset;
  return out;
}

/**
 * A plain JSON-shaped object: an ordinary or null-prototype object, never an array or a
 * class instance (e.g. `Date`, `Map`). Rejecting exotic instances at the boundary stops a
 * value that would serialise via `toJSON()` into a non-object (making the stored turn
 * unreadable) from ever being persisted.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function toTurnRole(value: unknown): TranscriptTurnRole {
  const match = TURN_ROLES.find((role) => role === value);
  if (match !== undefined) return match;
  throw new TranscriptCorruptionError(`invalid transcript turn role: ${JSON.stringify(value)}`);
}

function toContentType(value: unknown): TranscriptContentType {
  const match = CONTENT_TYPES.find((type) => type === value);
  if (match !== undefined) return match;
  throw new TranscriptCorruptionError(`invalid transcript content type: ${JSON.stringify(value)}`);
}

/**
 * The payload key each content type carries: TEXT→`text`, DOCUMENT→`documentReference`,
 * OBJECT→`object`; UNSPECIFIED carries none. Drives the per-`contentType` payload
 * invariant enforced by {@link toContentBlock}.
 */
const CONTENT_PAYLOAD_KEYS = ["text", "documentReference", "object"] as const;
const CONTENT_TYPE_PAYLOAD: Record<TranscriptContentType, (typeof CONTENT_PAYLOAD_KEYS)[number] | null> = {
  TEXT: "text",
  DOCUMENT: "documentReference",
  OBJECT: "object",
  UNSPECIFIED: null,
};

/**
 * Validate a value into a canonical content block, enforcing the per-`contentType`
 * payload invariant: a block carries exactly the one payload its type mandates
 * (TEXT→text, DOCUMENT→documentReference, OBJECT→object) — never a missing, mismatched
 * or multiple payload — and UNSPECIFIED carries none. This is the single validator both
 * the write path (record) and the read path (deserialise) run through, so the two can
 * never drift and a malformed block can neither persist nor round-trip. It emits only
 * that one payload key, so serialise/deserialise round-trips exactly.
 */
function toContentBlock(value: unknown): TranscriptContentBlock {
  if (!isPlainObject(value)) {
    throw new TranscriptCorruptionError(`transcript content block must be an object, got ${JSON.stringify(value)}`);
  }
  const contentType = toContentType(value.contentType);
  const present = CONTENT_PAYLOAD_KEYS.filter((key) => key in value && value[key] !== undefined);
  const expected = CONTENT_TYPE_PAYLOAD[contentType];
  if (expected === null) {
    if (present.length > 0) {
      throw new TranscriptCorruptionError(
        `${contentType} content block must carry no payload, got ${JSON.stringify(present)}`,
      );
    }
    return { contentType };
  }
  if (present.length !== 1 || present[0] !== expected) {
    throw new TranscriptCorruptionError(
      `${contentType} content block must carry exactly its ${expected} payload, got ${JSON.stringify(present)}`,
    );
  }
  if (expected === "text") {
    const text = value.text;
    if (typeof text !== "string") {
      throw new TranscriptCorruptionError(`content block text must be a string, got ${JSON.stringify(text)}`);
    }
    return { contentType, text };
  }
  if (expected === "documentReference") {
    const documentReference = value.documentReference;
    if (typeof documentReference !== "string") {
      throw new TranscriptCorruptionError(
        `content block documentReference must be a string, got ${JSON.stringify(documentReference)}`,
      );
    }
    return { contentType, documentReference };
  }
  return { contentType, object: value.object };
}

/**
 * Validate a value into a canonical tool call — the single validator both the write and
 * read paths run through. Mirrors Camunda's `AgentHistoryEmbeddedToolCallValue`.
 */
function toToolCall(value: unknown): TranscriptToolCall {
  if (!isPlainObject(value)) {
    throw new TranscriptCorruptionError(`transcript tool call must be an object, got ${JSON.stringify(value)}`);
  }
  const { toolCallId, toolName, elementId } = value;
  if (typeof toolCallId !== "string") {
    throw new TranscriptCorruptionError(`tool call toolCallId must be a string, got ${JSON.stringify(toolCallId)}`);
  }
  if (typeof toolName !== "string") {
    throw new TranscriptCorruptionError(`tool call toolName must be a string, got ${JSON.stringify(toolName)}`);
  }
  const args = value.arguments;
  if (!isPlainObject(args)) {
    throw new TranscriptCorruptionError(`tool call arguments must be an object, got ${JSON.stringify(args)}`);
  }
  const out: { toolCallId: string; toolName: string; elementId?: string; arguments: Record<string, unknown> } = {
    toolCallId,
    toolName,
    arguments: args,
  };
  if (elementId !== undefined) {
    if (typeof elementId !== "string") {
      throw new TranscriptCorruptionError(`tool call elementId must be a string, got ${JSON.stringify(elementId)}`);
    }
    out.elementId = elementId;
  }
  return out;
}

/** A JSON-parsed array (the round-tripped canonical blocks/tool calls). */
function toArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TranscriptCorruptionError(`expected an array, got ${JSON.stringify(value)}`);
  return value;
}

/**
 * Redact a canonical content block's payload only. The envelope (its keys and the
 * `contentType` discriminant) is schema, not data: redacting it (e.g. a registered
 * secret equal to `object`) would make the stored turn unreadable.
 */
function redactContentBlock(block: TranscriptContentBlock, registry: SecretRegistry): TranscriptContentBlock {
  const { contentType } = block;
  if (block.text !== undefined) return { contentType, text: redactText(block.text, registry) };
  if (block.documentReference !== undefined) {
    return { contentType, documentReference: redactText(block.documentReference, registry) };
  }
  if ("object" in block) return { contentType, object: redactValue(block.object, registry) };
  return { contentType };
}

/** Redact a canonical tool call's values and user-defined argument keys, never its envelope keys. */
function redactToolCall(call: TranscriptToolCall, registry: SecretRegistry): TranscriptToolCall {
  const args = redactValue(call.arguments, registry);
  if (!isPlainObject(args)) throw new TranscriptCorruptionError("redacted tool call arguments must be an object");
  return {
    toolCallId: redactText(call.toolCallId, registry),
    toolName: redactText(call.toolName, registry),
    ...(call.elementId === undefined ? {} : { elementId: redactText(call.elementId, registry) }),
    arguments: args,
  };
}

function readMetric(source: Record<string, unknown>, key: keyof TranscriptTurnMetrics): number {
  const value = source[key];
  if (!isNonNegInt(value)) {
    throw new TranscriptCorruptionError(
      `transcript metric "${key}" must be a non-negative safe integer, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Validate a value into canonical per-turn metrics — the single validator both the write
 * and read paths run through. Every field must be a non-negative safe integer: Camunda's
 * `AgentHistoryMetricsValue` token counts and `durationMs` are integer-valued and cannot be
 * negative, so an out-of-domain value is treated as corruption rather than round-tripped.
 */
function toMetrics(value: unknown): TranscriptTurnMetrics {
  if (!isPlainObject(value)) {
    throw new TranscriptCorruptionError(`transcript turn metrics must be an object, got ${JSON.stringify(value)}`);
  }
  return {
    inputTokens: readMetric(value, "inputTokens"),
    outputTokens: readMetric(value, "outputTokens"),
    reasoningTokenCount: readMetric(value, "reasoningTokenCount"),
    cacheCreationTokenCount: readMetric(value, "cacheCreationTokenCount"),
    cacheReadTokenCount: readMetric(value, "cacheReadTokenCount"),
    durationMs: readMetric(value, "durationMs"),
  };
}

/**
 * Parse a JSON column, re-raising a malformed-JSON `SyntaxError` as a
 * {@link TranscriptCorruptionError} so every read-back failure surfaces through the store's
 * single corruption signal rather than a raw parse error.
 */
function parseJsonColumn(json: string, label: string): unknown {
  try {
    return JSON.parse(json);
  } catch (err) {
    throw new TranscriptCorruptionError(
      `transcript turn ${label} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Parse a JSON array column, failing with a corruption error on invalid JSON or non-arrays. */
function parseJsonArray(json: string, label: string): unknown[] {
  const parsed = parseJsonColumn(json, label);
  if (!Array.isArray(parsed)) {
    throw new TranscriptCorruptionError(`transcript turn ${label} must be a JSON array, got ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

/**
 * Serialise a validated turn payload for storage, re-raising a non-serialisable value
 * (e.g. a `bigint`, which makes `JSON.stringify` throw a `TypeError`) as a
 * {@link TranscriptCorruptionError} so the untyped write boundary only ever surfaces the
 * store's own error taxonomy.
 */
function stringifyJson(value: unknown, label: string): string {
  try {
    return JSON.stringify(value);
  } catch (err) {
    throw new TranscriptCorruptionError(
      `transcript turn ${label} is not JSON-serialisable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Reconstruct a structured turn from its DB row, validating every field so a corrupted
 * or hand-edited row fails fast with a {@link TranscriptCorruptionError} rather than
 * silently propagating an out-of-domain value. `turn_sequence`, `loop_iteration` and
 * `produced_at` are held to the same non-negative-safe-integer domain the write path
 * enforces.
 */
function toTurn(row: DbTurnRow): TranscriptTurn {
  if (!isRecordableOffset(row.turn_sequence)) {
    throw new TranscriptCorruptionError(
      `transcript turn sequence must be a non-negative safe integer, got ${JSON.stringify(row.turn_sequence)}`,
    );
  }
  if (!isNonNegInt(row.loop_iteration)) {
    throw new TranscriptCorruptionError(
      `transcript turn loopIteration must be a non-negative safe integer, got ${JSON.stringify(row.loop_iteration)}`,
    );
  }
  const out: {
    sequence: number;
    loopIteration: number;
    role: TranscriptTurnRole;
    content: TranscriptContentBlock[];
    toolCalls: TranscriptToolCall[];
    metrics?: TranscriptTurnMetrics;
    producedAt?: number;
  } = {
    sequence: row.turn_sequence,
    loopIteration: row.loop_iteration,
    role: toTurnRole(row.role),
    content: parseJsonArray(row.content, "content").map(toContentBlock),
    toolCalls: parseJsonArray(row.tool_calls, "toolCalls").map(toToolCall),
  };
  if (row.metrics !== null) {
    out.metrics = toMetrics(parseJsonColumn(row.metrics, "metrics"));
  }
  if (row.produced_at !== null) {
    if (!isNonNegInt(row.produced_at)) {
      throw new TranscriptCorruptionError(
        `transcript turn producedAt must be a non-negative safe integer, got ${JSON.stringify(row.produced_at)}`,
      );
    }
    out.producedAt = row.produced_at;
  }
  return out;
}

/**
 * Raised when a transcript row read back from storage holds a value outside its
 * domain (e.g. an unknown `lifecycle`/`status`), signalling schema corruption or a
 * bad manual write. Fail fast rather than silently coercing to a default, which
 * would mask the corruption and skew retention decisions.
 */
export class TranscriptCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptCorruptionError";
  }
}

/**
 * Raised when an operation targets a lifecycle it does not apply to (e.g.
 * completing a `long-lived` stream, which by definition never completes).
 */
export class TranscriptLifecycleError extends Error {
  readonly stream: string;
  constructor(stream: string, message: string) {
    super(message);
    this.name = "TranscriptLifecycleError";
    this.stream = stream;
  }
}

/** The most stored rows {@link TranscriptStore} re-reads as redaction carry-over per append. */
export const CARRY_MAX_ROWS = 256;

/** The most streams whose raw redaction carry-over {@link TranscriptStore} holds in memory (LRU). */
export const RAW_CARRY_MAX_STREAMS = 256;

/**
 * A stream's raw (unredacted) carry-over, held in memory only: the raw text of its most
 * recent non-empty rows, and the spans already redacted in it (coordinates relative to
 * the first row; a span may start before it). Never persisted.
 */
interface RawCarry {
  rows: { offset: number; raw: string }[];
  spans: RedactionSpan[];
  /**
   * The {@link TranscriptStore.truncateBefore} boundary: held rows below it were deleted
   * from storage, but their raw text is still the context a later chunk may continue.
   */
  floor?: number;
  /** The offset of the last chunk this handle recorded: a row between it and the next append is another handle's. */
  last: number;
  /**
   * Set when the raw carry overflowed {@link REDACTION_CARRY_MAX} with a secret still open at
   * its end: the redacted tail (ending in that secret's marker) the next chunk is inferred
   * against, failing closed — independent of the stored rows, which truncation may remove.
   */
  context?: string;
  /**
   * The stored (redacted) text of every held row and of `last`, as this handle wrote it.
   * Reuse of the carry requires the stored rows to still match: a caller's outer
   * transaction can roll back this handle's writes (and another handle can then reuse
   * those offsets) without this handle observing it.
   */
  stored?: ReadonlyMap<number, string>;
}

/** The largest delay Node/browser timers honour (2^31-1 ms); larger values clamp to 1ms. */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Max offsets per `IN (…)` lookup (well under SQLite's bound-parameter limit). */
const ROWS_AT_BATCH = 500;

export class TranscriptStore {
  readonly #db: SqliteDb;
  readonly #ephemeralRetentionMs: number;
  readonly #clock: Clock;
  readonly #secrets = new SecretRegistry();
  /** Per-stream raw carry-over (LRU by insertion order), so split secrets are found in raw text. */
  readonly #rawCarry = new Map<string, RawCarry>();

  constructor(db: SqliteDb, options: TranscriptStoreOptions = {}) {
    const retentionMs = options.ephemeralRetentionMs ?? DEFAULT_EPHEMERAL_RETENTION_MS;
    if (!(typeof retentionMs === "number" && Number.isFinite(retentionMs) && retentionMs >= 0)) {
      throw new RangeError(
        `ephemeralRetentionMs must be a finite non-negative number, got ${retentionMs}`,
      );
    }
    this.#db = db;
    this.#ephemeralRetentionMs = retentionMs;
    this.#clock = options.clock ?? systemClock;
    if (options.secrets !== undefined) this.#secrets.register(options.secrets);
    const sweep = options.retentionSweep ?? true;
    if (sweep !== false) {
      this.#stopSweeper = this.startRetentionSweeper(sweep === true ? undefined : sweep, options.onSweepError);
    }
  }

  #stopSweeper: (() => void) | undefined;

  /** Stop the automatic retention sweeper (idempotent). The database is the caller's to close. */
  close(): void {
    this.#stopSweeper?.();
    this.#stopSweeper = undefined;
  }

  /**
   * Register exact secret values (e.g. the credentials a worker resolved) so they are
   * redacted to `[REDACTED:registered]` from every chunk and turn recorded afterwards.
   * Values shorter than 6 characters are ignored.
   */
  registerSecrets(values: Iterable<string>): void {
    this.#secrets.register(values);
  }

  /**
   * Enforce ephemeral retention on a timer, so an idle store (no reads or writes) still
   * retires expired transcripts. Runs {@link sweep} every `intervalMs` (default: the
   * retention window, clamped to [1s, {@link MAX_TIMER_DELAY_MS}]) on an unref'd timer;
   * call the returned function to stop. An explicit interval above the timer limit is
   * rejected (Node would clamp it to 1ms and spin). A failing sweep never escapes the
   * timer: it is handed to `onError` (default: ignored) and retried on the next interval.
   */
  startRetentionSweeper(
    intervalMs: number = Math.min(MAX_TIMER_DELAY_MS, Math.max(1000, this.#ephemeralRetentionMs)),
    onError: (error: unknown) => void = () => {},
  ): () => void {
    if (!(Number.isFinite(intervalMs) && intervalMs > 0 && intervalMs <= MAX_TIMER_DELAY_MS)) {
      throw new RangeError(
        `retention sweep interval must be a finite number in (0, ${MAX_TIMER_DELAY_MS}], got ${intervalMs}`,
      );
    }
    const timer = setInterval(() => {
      try {
        this.sweep();
      } catch (error) {
        // Transient failures (e.g. SQLITE_BUSY) are reported and retried next interval.
        onError(error);
      }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** The completed-ephemeral retention window in ms. */
  get ephemeralRetentionMs(): number {
    return this.#ephemeralRetentionMs;
  }

  /**
   * Apply the canonical transcript DDL (idempotent). Callers that let the app
   * DataLayer migration runner apply the transcript migrations
   * (`db/migrations/002_agentic_transcript.sql` for the chunk stream and
   * `db/migrations/008_agentic_transcript_turns.sql` for the turn-structured
   * view) do not need this — but it is provided so the store is usable against a
   * bare source too. The DDL is identical to the migrations (drift-guarded).
   */
  ensureSchema(): void {
    this.#db.exec(TRANSCRIPT_SCHEMA_SQL);
    this.#db.exec(TRANSCRIPT_TURN_SCHEMA_SQL);
  }

  /**
   * Open (or fetch) a stream's transcript with the given lifecycle. Idempotent:
   * a first call stamps `created_at` and the lifecycle; later calls return the
   * existing row unchanged (lifecycle is first-wins and never mutates). Returns
   * the stored metadata row.
   */
  open(stream: string, lifecycle: TranscriptLifecycle): TranscriptStream {
    this.#expire();
    this.#db.run(
      `INSERT INTO ${TRANSCRIPT_STREAM_TABLE} (stream, lifecycle, status, created_at, next_offset)
       VALUES (?, ?, 'open', ?, 0)
       ON CONFLICT(stream) DO NOTHING`,
      [stream, lifecycle, new Date(this.#clock.now()).toISOString()],
    );
    const row = this.get(stream);
    if (row === undefined) {
      throw new Error(`transcript stream row vanished immediately after open: ${stream}`);
    }
    return row;
  }

  /**
   * Record chunks into a stream's durable transcript, idempotently. Each chunk is
   * keyed `(stream, offset)`, so re-recording an already-stored offset (a retry, a
   * re-flush, an overlapping reattach) is a no-op — never a duplicate. Auto-opens
   * the stream with `lifecycle` (default `long-lived`) if it is not open yet; if the
   * stream already exists under a different lifecycle this throws a
   * {@link TranscriptLifecycleError} before writing anything (lifecycle is
   * first-wins), so a mismatched flush cannot leave a partial write.
   * The batch is atomic: if any entry has an invalid offset (or a write fails)
   * partway through, the whole call rolls back — it records every chunk or none.
   * Returns the number of newly-persisted chunks.
   *
   * This is the incremental path a long-lived stream uses; {@link flush} builds on
   * it for the ephemeral completion path.
   */
  record(
    stream: string,
    entries: Iterable<TranscriptChunk>,
    lifecycle: TranscriptLifecycle = "long-lived",
  ): number {
    const meta = this.open(stream, lifecycle);
    if (meta.lifecycle !== lifecycle) {
      throw new TranscriptLifecycleError(
        stream,
        `refusing to record into "${stream}" with lifecycle=${lifecycle}; the stream is ${meta.lifecycle} (lifecycle is first-wins)`,
      );
    }
    const at = new Date(this.#clock.now()).toISOString();
    // Make the batch write + window refresh all-or-nothing. If a later entry is
    // invalid (or any write throws) partway through, the SAVEPOINT rolls back so
    // record() never leaves partially-persisted chunks or stale first/next-offset
    // metadata — it either records the whole batch or nothing.
    return this.#atomic(() => {
      let written = 0;
      for (const entry of entries) {
        if (!isRecordableOffset(entry.offset)) {
          throw new RangeError(
            `transcript offset must be a non-negative safe integer below Number.MAX_SAFE_INTEGER, got ${entry.offset}`,
          );
        }
        const exists = this.#db.all(
          `SELECT 1 FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ? AND chunk_offset = ?`,
          [stream, entry.offset],
        );
        if (exists.length > 0) continue;
        // Cross-chunk redaction only re-scans the chunks *before* an offset, so a chunk
        // inserted behind an already-stored later chunk could leave a split secret's
        // tail unredacted at rest. Fail closed: offsets must be appended monotonically.
        const later = this.#db.all<{ chunk_offset: number }>(
          `SELECT chunk_offset FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ? AND chunk_offset > ? LIMIT 1`,
          [stream, entry.offset],
        );
        if (later.length > 0) {
          throw new RangeError(
            `transcript offset ${entry.offset} is behind already-recorded offset ${later[0]?.chunk_offset}; offsets must be appended in order`,
          );
        }
        const prior = this.#carryOver(stream, entry.offset);
        const redacted = this.#redactChunk(stream, prior, entry.offset, String(entry.chunk));
        const storedChunks = new Map(prior.map((row) => [row.chunk_offset, row.chunk]));
        for (const { offset, chunk } of redacted.previous) {
          // A row absent from `prior` is a held row stored empty.
          if (chunk !== (storedChunks.get(offset) ?? "")) {
            this.#db.run(`UPDATE ${TRANSCRIPT_CHUNK_TABLE} SET chunk = ? WHERE stream = ? AND chunk_offset = ?`, [
              chunk,
              stream,
              offset,
            ]);
          }
        }
        const { changes } = this.#db.run(
          `INSERT INTO ${TRANSCRIPT_CHUNK_TABLE} (stream, chunk_offset, chunk, appended_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(stream, chunk_offset) DO NOTHING`,
          [stream, entry.offset, redacted.chunk, at],
        );
        written += changes;
        this.#snapshotCarry(stream);
      }
      this.#refreshWindow(stream);
      return written;
    });
  }

  /**
   * Flush a resume-from-offset source (an S5 {@link ReplayRing}) into a stream's
   * durable transcript. Persists the source's entire retained window
   * (`source.since(0)`) idempotently and advances the stream's high-water mark to
   * `source.nextOffset` (so the recorded `nextOffset` reflects everything ever
   * produced, even chunks the ring already evicted). Returns the number of
   * newly-persisted chunks.
   *
   * For an `ephemeral` stream this is the job-completion flush: it also marks the
   * transcript `completed` (stamping `completed_at`), after which {@link read}
   * yields the durable transcript and {@link sweep} may later retire it. For a
   * `long-lived` stream it is a snapshot checkpoint that leaves the stream `open`.
   */
  flush(stream: string, source: TranscriptRing, lifecycle: TranscriptLifecycle): number {
    const written = this.record(stream, source.since(0).entries, lifecycle);
    // Advance the high-water mark to the source's nextOffset. The ring may have
    // evicted early chunks, so its nextOffset can exceed maxStoredOffset+1; the
    // recorded next_offset must reflect the true stream length for a later
    // reattach's gap accounting to be correct.
    if (isNonNegInt(source.nextOffset)) {
      this.#raiseNextOffset(stream, source.nextOffset);
    }
    if (lifecycle === "ephemeral") {
      this.#complete(stream);
    }
    return written;
  }

  /**
   * Reattach a consumer from offset `from` (inclusive). Returns the retained
   * chunks with `offset >= from`, the live `nextOffset`, and a `gap` flag when
   * `from` predates the oldest retained offset (retention dropped chunks the
   * consumer wanted). Mirrors the S5 {@link ReplayRing.since} contract exactly,
   * so a reattach behaves identically whether it resumes from the live ring or
   * the durable transcript.
   */
  since(stream: string, from: number): TranscriptSlice {
    this.#expire();
    if (!isNonNegInt(from)) {
      throw new RangeError(`since(from) requires a non-negative safe integer, got ${from}`);
    }
    const meta = this.get(stream);
    if (meta === undefined) {
      return { entries: [], gap: false, nextOffset: 0 };
    }
    const entries = this.#db
      .all<DbChunkRow>(
        `SELECT chunk_offset, chunk FROM ${TRANSCRIPT_CHUNK_TABLE}
         WHERE stream = ? AND chunk_offset >= ? ORDER BY chunk_offset`,
        [stream, from],
      )
      .map((r): TranscriptChunk => ({ offset: r.chunk_offset, chunk: r.chunk }));
    // A gap means the consumer asked for an offset older than anything retained.
    // Only meaningful while chunks remain: with an empty (fully-swept or freshly
    // opened) transcript there is nothing to have "lost", so gap is false.
    const gap = meta.firstOffset !== undefined && from < meta.firstOffset;
    return { entries, gap, nextOffset: meta.nextOffset };
  }

  /** Read a stream's whole durable transcript in offset order. */
  read(stream: string): TranscriptChunk[] {
    this.#expire();
    return this.#db
      .all<DbChunkRow>(
        `SELECT chunk_offset, chunk FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ? ORDER BY chunk_offset`,
        [stream],
      )
      .map((r): TranscriptChunk => ({ offset: r.chunk_offset, chunk: r.chunk }));
  }

  /**
   * Record structured turns into a stream's additive turn-structured view — the
   * Camunda `AgentHistoryRecordValue` parity layer (issue #475). Each turn is
   * keyed `(stream, sequence)` so re-recording an already-stored sequence (a
   * retry, a re-emit, an overlapping reattach) is a no-op — never a duplicate,
   * exactly the idempotency the chunk stream gets from `(stream, offset)`.
   *
   * This is purely additive: it never reads or writes the raw chunk stream or the
   * stream's offset window, so it cannot regress any existing chunk reader. It
   * auto-opens the stream (default `long-lived`) so the turns hang off a stream
   * row; a lifecycle mismatch throws a {@link TranscriptLifecycleError} before
   * writing anything (lifecycle is first-wins). The batch is atomic: an invalid
   * turn (or any failed write) partway through rolls the whole call back — it
   * records every turn or none. Returns the number of newly-persisted turns.
   */
  recordTurns(
    stream: string,
    turns: Iterable<TranscriptTurn>,
    lifecycle: TranscriptLifecycle = "long-lived",
  ): number {
    const meta = this.open(stream, lifecycle);
    if (meta.lifecycle !== lifecycle) {
      throw new TranscriptLifecycleError(
        stream,
        `refusing to record turns into "${stream}" with lifecycle=${lifecycle}; the stream is ${meta.lifecycle} (lifecycle is first-wins)`,
      );
    }
    const at = new Date(this.#clock.now()).toISOString();
    return this.#atomic(() => {
      let written = 0;
      for (const turn of turns) {
        if (!isPlainObject(turn)) {
          throw new TranscriptCorruptionError(
            `transcript turn must be an object, got ${JSON.stringify(turn)}`,
          );
        }
        if (!isRecordableOffset(turn.sequence)) {
          throw new RangeError(
            `transcript turn sequence must be a non-negative safe integer below Number.MAX_SAFE_INTEGER, got ${turn.sequence}`,
          );
        }
        if (!isNonNegInt(turn.loopIteration)) {
          throw new RangeError(
            `transcript turn loopIteration must be a non-negative safe integer, got ${turn.loopIteration}`,
          );
        }
        const role = toTurnRole(turn.role);
        if (!Array.isArray(turn.content)) {
          throw new TranscriptCorruptionError(
            `transcript turn content must be an array, got ${JSON.stringify(turn.content)}`,
          );
        }
        if (!Array.isArray(turn.toolCalls)) {
          throw new TranscriptCorruptionError(
            `transcript turn toolCalls must be an array, got ${JSON.stringify(turn.toolCalls)}`,
          );
        }
        const content = stringifyJson(
          toArray(JSON.parse(stringifyJson(turn.content.map(toContentBlock), "content"))).map((b) =>
            redactContentBlock(toContentBlock(b), this.#secrets),
          ),
          "content",
        );
        const toolCalls = stringifyJson(
          toArray(JSON.parse(stringifyJson(turn.toolCalls.map(toToolCall), "toolCalls"))).map((c) =>
            redactToolCall(toToolCall(c), this.#secrets),
          ),
          "toolCalls",
        );
        const metrics = turn.metrics === undefined ? null : stringifyJson(toMetrics(turn.metrics), "metrics");
        let producedAt: number | null = null;
        if (turn.producedAt !== undefined) {
          if (!isNonNegInt(turn.producedAt)) {
            throw new RangeError(
              `transcript turn producedAt must be a non-negative safe integer (epoch millis), got ${turn.producedAt}`,
            );
          }
          producedAt = turn.producedAt;
        }
        const { changes } = this.#db.run(
          `INSERT INTO ${TRANSCRIPT_TURN_TABLE}
             (stream, turn_sequence, loop_iteration, role, content, tool_calls, metrics, produced_at, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(stream, turn_sequence) DO NOTHING`,
          [stream, turn.sequence, turn.loopIteration, role, content, toolCalls, metrics, producedAt, at],
        );
        written += changes;
      }
      return written;
    });
  }

  /** Read a stream's whole turn-structured transcript in `sequence` order. */
  readTurns(stream: string): TranscriptTurn[] {
    this.#expire();
    return this.#db
      .all<DbTurnRow>(
        `SELECT turn_sequence, loop_iteration, role, content, tool_calls, metrics, produced_at
         FROM ${TRANSCRIPT_TURN_TABLE} WHERE stream = ? ORDER BY turn_sequence`,
        [stream],
      )
      .map(toTurn);
  }

  /**
   * Apply a rolling retention window to a long-lived stream: drop every chunk with
   * `offset < before`. A subsequent {@link since} from an offset older than
   * `before` reports a `gap`. Returns the number of chunks dropped. Refuses to
   * truncate an `ephemeral` transcript (those are retained whole until swept) with
   * a {@link TranscriptLifecycleError}.
   */
  truncateBefore(stream: string, before: number): number {
    if (!isNonNegInt(before)) {
      throw new RangeError(`truncateBefore(before) requires a non-negative safe integer, got ${before}`);
    }
    const meta = this.get(stream);
    if (meta === undefined) return 0;
    if (meta.lifecycle === "ephemeral") {
      throw new TranscriptLifecycleError(
        stream,
        `refusing to truncate ephemeral transcript "${stream}"; ephemeral runs are retained whole until sweep()`,
      );
    }
    const { changes } = this.#db.run(
      `DELETE FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ? AND chunk_offset < ?`,
      [stream, before],
    );
    // Truncation drops stored rows, not the pending redaction context: a secret whose
    // start (and marker) was in a dropped row is still continued by the next chunk, so
    // the held raw rows stay usable as context below the new floor.
    const held = this.#rawCarry.get(stream);
    if (held !== undefined) held.floor = Math.max(held.floor ?? 0, before);
    if (changes > 0) this.#refreshWindow(stream);
    return changes;
  }

  /**
   * Retention sweep for completed ephemeral transcripts: drop every stream whose
   * `status = 'completed'` and whose `completed_at` is older than the retention
   * window, along with its chunks and structured turns. Long-lived streams are
   * never time-swept (they are bounded by {@link truncateBefore} instead). Returns
   * the removed stream ids.
   *
   * The selection and all deletes run inside a single SAVEPOINT (#atomic) so the
   * sweep is all-or-nothing: if any delete throws mid-sweep the whole batch rolls
   * back, so the DB is never left partially swept and the returned list always
   * matches what was actually deleted.
   */
  sweep(now: number = this.#clock.now()): string[] {
    const cutoffIso = new Date(now - this.#ephemeralRetentionMs).toISOString();
    return this.#atomic(() => {
      const removed = this.#db
        .all<{ stream: string }>(
          `SELECT stream FROM ${TRANSCRIPT_STREAM_TABLE}
           WHERE lifecycle = 'ephemeral' AND status = 'completed'
             AND completed_at IS NOT NULL AND completed_at < ?`,
          [cutoffIso],
        )
        .map((r) => r.stream);
      for (const stream of removed) {
        this.#db.run(`DELETE FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ?`, [stream]);
        this.#db.run(`DELETE FROM ${TRANSCRIPT_TURN_TABLE} WHERE stream = ?`, [stream]);
        this.#db.run(`DELETE FROM ${TRANSCRIPT_STREAM_TABLE} WHERE stream = ?`, [stream]);
        this.#rawCarry.delete(stream);
      }
      return removed;
    });
  }

  /** Look up a single stream's transcript metadata. */
  get(stream: string): TranscriptStream | undefined {
    this.#expire();
    const rows = this.#db.all<DbStreamRow>(
      `SELECT ${STREAM_METADATA_SELECT} FROM ${STREAM_METADATA_FROM_ONE} WHERE s.stream = ?`,
      [stream, stream],
    );
    const row = rows[0];
    return row === undefined ? undefined : toStream(row);
  }

  /** Every stream's metadata, ordered by first open then stream id. */
  list(): TranscriptStream[] {
    this.#expire();
    return this.#db
      .all<DbStreamRow>(
        `SELECT ${STREAM_METADATA_SELECT} FROM ${STREAM_METADATA_FROM_ALL} ORDER BY s.created_at, s.stream`,
      )
      .map(toStream);
  }

  /** Number of tracked streams. */
  count(): number {
    this.#expire();
    const rows = this.#db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TRANSCRIPT_STREAM_TABLE}`);
    return rows[0]?.n ?? 0;
  }

  /**
   * Redact `chunk` (to be stored at `offset`) against the carry-over `prior` rows. When
   * the raw text of exactly those rows is held in memory, the secret is found in raw text
   * (exactly as if it arrived in one chunk); otherwise (e.g. after a restart) the stored,
   * already-redacted rows are re-scanned and a marker's continuation is inferred, failing
   * closed. Either way the raw carry-over is updated for the next append.
   */
  #redactChunk(
    stream: string,
    prior: DbChunkRow[],
    offset: number,
    chunk: string,
  ): { chunk: string; previous: { offset: number; chunk: string }[] } {
    let held = this.#rawCarry.get(stream);
    this.#rawCarry.delete(stream); // re-inserted below: most recently used last
    // Another store handle appended (and may have rewritten earlier rows) since this
    // handle's last append: its raw carry is stale, so fall back to the stored rows.
    if (held !== undefined && !this.#carryCurrent(stream, held, offset)) held = undefined;
    if (held?.context !== undefined) {
      // Overflowed carry with an open secret: infer its continuation from the held tail.
      const result = redactRaw([held.context], chunk, this.#secrets, [], true);
      const end = held.context.length + chunk.length;
      if (chunk.length === 0 || result.spans.some((sp) => sp.end >= end)) {
        // Still open: its marker exists only in this redacted context (truncation removed
        // the stored one), so keep the bounded redacted context until the value ends.
        const keep = Math.max(REDACTION_CARRY_WINDOW, this.#secrets.maxLength);
        const carry: RawCarry = { rows: [], spans: [], last: offset, context: (held.context + result.chunk).slice(-keep) };
        // An empty chunk ends nothing: the open secret's context is kept as is.
        if (held.floor !== undefined) carry.floor = held.floor;
        this.#rawCarry.set(stream, carry);
      } else {
        this.#holdCarry(stream, result, held.context.length, [], offset, chunk, held.floor);
      }
      return { chunk: result.chunk, previous: [] };
    }
    const heldRows = held?.rows ?? [];
    // Align the held raw rows with the newest carry-over rows. `prior` is every non-empty
    // stored row back to its oldest, so a held row newer than the next unmatched prior row
    // but absent from `prior` was stored empty (wholly redacted): its raw text is still
    // needed, so it is kept rather than discarding the raw carry-over.
    let i = heldRows.length - 1;
    let j = prior.length - 1;
    let oldestMatched = heldRows.length;
    while (i >= 0) {
      const h = heldRows[i];
      const p = prior[j];
      if (h === undefined) break;
      if (p !== undefined && h.offset === p.chunk_offset) {
        j--;
        oldestMatched = i;
      } else if (p === undefined && held?.floor !== undefined && h.offset < (prior[j + 1]?.chunk_offset ?? offset)) {
        // Past the stored rows of a truncated stream: a truncated row (no longer stored)
        // or an empty one after it — their raw text is still the preceding context.
        oldestMatched = i;
      } else if (!(p !== undefined && h.offset > p.chunk_offset && h.offset < (prior[j + 1]?.chunk_offset ?? offset))) {
        break;
      }
      i--;
    }
    // The raw run must start at a matched row: an empty row directly after the stored
    // (redacted) prefix may continue a marker there, which only inference can extend.
    i = oldestMatched - 1;
    const stored = prior.slice(0, j + 1).map((r) => r.chunk);
    const raw = heldRows.slice(i + 1);
    const k = raw.length;
    const storedLength = stored.reduce((n, t) => n + t.length, 0);
    const dropped = heldRows.slice(0, i + 1).reduce((n, r) => n + r.raw.length, 0);
    // Held spans, re-based onto the raw rows kept (after the stored prefix).
    const keptSpans = k === 0 ? [] : (held?.spans ?? [])
      .map((sp) => ({ ...sp, start: sp.start - dropped + storedLength, end: sp.end - dropped + storedLength }))
      .filter((sp) => sp.end > storedLength)
      // A span reaching back into the (redacted) stored prefix keeps its marker there.
      .map((sp) => (sp.start < storedLength ? { ...sp, start: storedLength, continued: true } : sp));
    // Wholly raw carry-over: find secrets exactly as if the text arrived in one chunk.
    // Otherwise the stored prefix is already redacted, so a marker's continuation is
    // inferred, failing closed.
    const inferContinuation = k === 0 || stored.length > 0;
    const result = redactRaw([...stored, ...raw.map((r) => r.raw)], chunk, this.#secrets, keptSpans, inferContinuation);
    this.#holdCarry(stream, result, storedLength, raw, offset, chunk, held?.floor);
    const offsets = [...prior.slice(0, j + 1).map((r) => r.chunk_offset), ...raw.map((r) => r.offset)];
    return {
      chunk: result.chunk,
      previous: result.previous.map((chunk, n) => ({ offset: offsets[n] ?? -1, chunk })),
    };
  }

  /**
   * Whether `held` still describes storage: no row between its last append and `offset`,
   * and every row it remembers (at or above the truncation floor) still stored exactly
   * as this handle wrote it. Fails closed: a carry without a stored snapshot is stale.
   */
  #carryCurrent(stream: string, held: RawCarry, offset: number): boolean {
    if (held.stored === undefined) return false;
    const floor = held.floor ?? 0;
    const stored = held.stored;
    // Every row the carry remembers — snapshotted or raw-only — is checked, below the
    // floor too: a truncation can be rolled back, or another handle can refill a
    // truncated offset, and either makes the remembered raw text stale.
    const offsets = [...new Set([...stored.keys(), ...held.rows.map((r) => r.offset)])];
    const foreign = this.#db.all<{ chunk_offset: number }>(
      `SELECT chunk_offset FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ? AND chunk_offset BETWEEN ? AND ? LIMIT 1`,
      [stream, held.last + 1, offset - 1],
    );
    if (foreign.length > 0) return false;
    const actual = this.#rowsAt(stream, offsets);
    return offsets.every((o) => {
      const now = actual.get(o);
      // Below the floor a remembered row may be gone (truncated), never different.
      if (now === undefined && o < floor) return true;
      return now === stored.get(o);
    });
  }

  /**
   * The stored text of exactly the rows at `offsets` (absent rows omitted), read in
   * bounded batches — never the whole offset range, which empty chunks can make
   * arbitrarily long.
   */
  #rowsAt(stream: string, offsets: readonly number[]): Map<number, string> {
    const out = new Map<number, string>();
    for (let i = 0; i < offsets.length; i += ROWS_AT_BATCH) {
      const batch = offsets.slice(i, i + ROWS_AT_BATCH);
      const rows = this.#db.all<{ chunk_offset: number; chunk: string }>(
        `SELECT chunk_offset, chunk FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ? AND chunk_offset IN (${batch.map(() => "?").join(", ")})`,
        [stream, ...batch],
      );
      for (const r of rows) out.set(r.chunk_offset, r.chunk);
    }
    return out;
  }

  /** Snapshot the stored text of the rows `stream`'s raw carry remembers (after a write). */
  #snapshotCarry(stream: string): void {
    const held = this.#rawCarry.get(stream);
    if (held === undefined) return;
    const offsets = new Set([...held.rows.map((r) => r.offset), held.last]);
    const stored = this.#rowsAt(stream, [...offsets]);
    // Replaced, never mutated in place: #atomic's rollback snapshot holds the old object.
    this.#rawCarry.set(stream, { ...held, stored });
  }

  /** Diagnostics: the UTF-16 length of raw (unredacted) text held in memory for `stream`. */
  rawCarryLength(stream: string): number {
    const held = this.#rawCarry.get(stream);
    return (held?.rows ?? []).reduce((n, r) => n + r.raw.length, 0) + (held?.context?.length ?? 0);
  }

  /**
   * Hold the raw carry-over after redacting `chunk` at `offset`: the raw rows (after a
   * redacted prefix of `prefixLength`) plus the chunk, and every span reaching them.
   * Bounded including the new chunk: past {@link REDACTION_CARRY_MAX} the raw text is
   * dropped — keeping only the redacted tail when a secret is still open at its end, so
   * its continuation is redacted even if truncation removed the stored marker.
   */
  #holdCarry(
    stream: string,
    result: { chunk: string; previous: string[]; spans: RedactionSpan[] },
    prefixLength: number,
    raw: { offset: number; raw: string }[],
    offset: number,
    chunk: string,
    floor: number | undefined,
  ): void {
    const rows = chunk.length > 0 ? [...raw, { offset, raw: chunk }] : raw;
    const rawLength = rows.reduce((n, r) => n + r.raw.length, 0);
    const end = prefixLength + rawLength;
    let carry: RawCarry;
    if (rawLength <= Math.max(REDACTION_CARRY_MAX, this.#secrets.maxLength)) {
      const spans = result.spans
        .map((sp) => ({ ...sp, start: sp.start - prefixLength, end: sp.end - prefixLength }))
        .filter((sp) => sp.end > 0);
      carry = { rows, spans, last: offset };
    } else if (result.spans.some((sp) => sp.end >= end)) {
      const redacted = result.previous.join("") + result.chunk;
      const keep = Math.max(REDACTION_CARRY_WINDOW, this.#secrets.maxLength);
      carry = { rows: [], spans: [], last: offset, context: redacted.slice(-keep) };
    } else {
      carry = { rows: [], spans: [], last: offset };
    }
    if (floor !== undefined) carry.floor = floor;
    this.#rawCarry.set(stream, carry);
    while (this.#rawCarry.size > RAW_CARRY_MAX_STREAMS) {
      const oldest = this.#rawCarry.keys().next().value;
      if (oldest === undefined) break;
      this.#rawCarry.delete(oldest);
    }
  }

  /**
   * The stored chunks immediately preceding `offset` (oldest first), covering at least
   * the redaction carry-over window — re-scanned with a new chunk so a secret split
   * across a chunk boundary is still caught.
   */
  #carryOver(stream: string, offset: number): DbChunkRow[] {
    const window = Math.max(REDACTION_CARRY_WINDOW, this.#secrets.maxLength);
    // Bounded bulk tail reads (CARRY_MAX_ROWS per page), paged until the character
    // window is covered: the row limit bounds each query, never the window itself, so
    // many tiny chunks cannot push a split secret's start out of the carry-over. Empty
    // chunks (compared with '' — SQLite's length() stops at a NUL) carry no text and are skipped, so they cannot hide a preceding marker.
    const rows: DbChunkRow[] = [];
    let total = 0;
    let before = offset;
    // Past the window, keep reading back (up to REDACTION_CARRY_MAX) until the oldest row
    // read contains whitespace: the token run the new chunk may continue then starts
    // inside the carry-over, so a long secret is re-scanned from its start.
    const satisfied = () =>
      total >= window && (total >= Math.max(window, REDACTION_CARRY_MAX) || /\s/.test(rows[0]?.chunk ?? " "));
    while (!satisfied()) {
      const page = this.#db.all<DbChunkRow>(
        `SELECT chunk_offset, chunk FROM ${TRANSCRIPT_CHUNK_TABLE}
         WHERE stream = ? AND chunk_offset < ? AND chunk <> '' ORDER BY chunk_offset DESC LIMIT ?`,
        [stream, before, CARRY_MAX_ROWS],
      );
      for (const row of page) {
        if (satisfied()) break;
        rows.unshift(row);
        total += row.chunk.length;
      }
      const last = page[page.length - 1];
      if (page.length < CARRY_MAX_ROWS || last === undefined) break;
      before = last.chunk_offset;
    }
    return rows;
  }

  /**
   * Enforce the ephemeral retention window on every read and write: expired completed
   * ephemeral transcripts are retired before anything is served, so retention never
   * depends on a host remembering to schedule {@link sweep} (nano-ide#683).
   */
  #expire(): void {
    this.sweep();
  }

  /** Mark an ephemeral stream completed (idempotent), stamping `completed_at`. */
  #complete(stream: string): void {
    const meta = this.get(stream);
    if (meta === undefined) return;
    if (meta.lifecycle !== "ephemeral") {
      throw new TranscriptLifecycleError(
        stream,
        `refusing to complete non-ephemeral transcript "${stream}" (lifecycle=${meta.lifecycle})`,
      );
    }
    if (meta.status === "completed") return;
    this.#db.run(
      `UPDATE ${TRANSCRIPT_STREAM_TABLE} SET status = 'completed', completed_at = ? WHERE stream = ?`,
      [new Date(this.#clock.now()).toISOString(), stream],
    );
  }

  /**
   * Recompute a stream's retained offset window (`first_offset`, and `next_offset`
   * raised to `max(chunk_offset)+1`) from the chunks actually stored. `next_offset`
   * is monotonic — it is never lowered below its recorded high-water mark, so a
   * truncation that drops the tail (there is none — truncation drops the head) or
   * a re-record cannot rewind the resume point.
   */
  #refreshWindow(stream: string): void {
    const agg = this.#db.all<{ mn: number | null; mx: number | null }>(
      `SELECT MIN(chunk_offset) AS mn, MAX(chunk_offset) AS mx FROM ${TRANSCRIPT_CHUNK_TABLE} WHERE stream = ?`,
      [stream],
    )[0];
    const minOffset = agg?.mn ?? null;
    const maxOffset = agg?.mx ?? null;
    const candidateNext = maxOffset === null ? 0 : maxOffset + 1;
    this.#db.run(
      `UPDATE ${TRANSCRIPT_STREAM_TABLE}
       SET first_offset = ?, next_offset = MAX(next_offset, ?)
       WHERE stream = ?`,
      [minOffset, candidateNext, stream],
    );
  }

  /** Raise a stream's `next_offset` high-water mark (never lowers it). */
  #raiseNextOffset(stream: string, nextOffset: number): void {
    this.#db.run(
      `UPDATE ${TRANSCRIPT_STREAM_TABLE} SET next_offset = MAX(next_offset, ?) WHERE stream = ?`,
      [nextOffset, stream],
    );
  }

  /**
   * Run `body` inside a SQLite SAVEPOINT so its writes are atomic: on any throw
   * the savepoint is rolled back (nothing it wrote persists) and the error is
   * re-raised; on success it is released. SAVEPOINTs nest, so this is safe
   * whether or not an outer transaction is already open.
   */
  #atomic<T>(body: () => T): T {
    // The in-memory raw carry-over mirrors what is stored, so it rolls back with the
    // SAVEPOINT (entries, evictions and LRU order); its values are never mutated in place.
    const carry = [...this.#rawCarry];
    this.#db.exec("SAVEPOINT nano_atomic");
    try {
      const result = body();
      this.#db.exec("RELEASE SAVEPOINT nano_atomic");
      return result;
    } catch (err) {
      this.#db.exec("ROLLBACK TO SAVEPOINT nano_atomic");
      this.#db.exec("RELEASE SAVEPOINT nano_atomic");
      this.#rawCarry.clear();
      for (const [stream, held] of carry) this.#rawCarry.set(stream, held);
      throw err;
    }
  }
}
