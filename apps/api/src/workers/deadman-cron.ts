/**
 * Dead-man alerting for homelab sources, and the cron dispatch that keeps it on
 * its own schedule.
 *
 * Contract: ../integrations/homelab-telemetry.md, Phase 3 (D8, D14). Every other
 * alert runs on the home server itself, so when that server stops nothing says
 * so. This check runs outside the home: every 5 minutes it reads each source's
 * `last_seen_at` from D1 and, through ntfy.sh (not the self-hosted ntfy, which
 * dies with the server), sends "Lab offline" once the source crosses the
 * offline band, "Lab still offline" every 60 minutes while it stays there, and
 * "Lab back online" once when it returns.
 *
 * - **Threshold** is `labFreshness` from `@central-command/types`, the same
 *   15-minute band the card shows, so the phone and the dashboard never disagree.
 * - **State** per source lives in KV (`CACHE`) under `deadman:v1:<source id>`,
 *   written only when a message was sent or the state is cleared. A run that
 *   sends nothing does no KV write.
 * - **Failure is retried by doing nothing.** A failed send writes no state, so
 *   the next run re-evaluates the source against its heartbeat and sends again
 *   only if the message is still due.
 * - **The topic is a secret** (`DEADMAN_NTFY_TOPIC`; anyone who knows it can
 *   read and post). It never goes into a log line: errors are logged by name and
 *   category only, never by message (a fetch error can carry the URL), and every
 *   line is also scrubbed of the topic as a backstop.
 *
 * DEPENDENCY-FREE ON PURPOSE. Like `services/gaming-queries.ts`, this module is
 * also loaded directly by Node (native type stripping) in
 * `scripts/check-deadman.ts`, which drives it with fake D1, KV, fetch and clock.
 * Node cannot follow the repo's extensionless relative imports, so the only
 * runtime import is `@central-command/types`, whose index has no imports. The
 * demo user id is passed in by the caller for the same reason.
 */
import { labFreshness } from "@central-command/types";

// ─── Cron dispatch ───────────────────────────────────────────────────────────

/** The dead-man check's own schedule. Must match `[triggers] crons` in wrangler.toml. */
export const DEADMAN_CRON = "*/5 * * * *";

/** Every job a Cron Trigger can start, by name. */
export type CronJob =
  | "riotRefresh"
  | "calendarRenewal"
  | "notificationPrune"
  | "linearRefresh"
  | "slackRefresh"
  | "trelloRefresh"
  | "tasksSync"
  | "deadmanCheck";

/** The twice-daily jobs, in the order the handler has always started them. */
const DAILY_JOBS: readonly CronJob[] = [
  "riotRefresh",
  "calendarRenewal",
  "notificationPrune",
  "linearRefresh",
  "slackRefresh",
  "trelloRefresh",
  "tasksSync",
];

/**
 * Which jobs each cron string runs. The two daily crons run exactly what they
 * ran before the dead-man check existed; the 5-minute cron runs only the check.
 * Anything else runs nothing.
 */
export const CRON_SCHEDULE: Readonly<Record<string, readonly CronJob[]>> = Object.freeze({
  "0 8 * * *": DAILY_JOBS,
  "0 20 * * *": DAILY_JOBS,
  [DEADMAN_CRON]: ["deadmanCheck"],
});

/**
 * Start the jobs for `cron` and hand each promise to `waitUntil`. Returns the
 * names started. The caller supplies every job (the record type makes a missing
 * one a compile error); an unknown cron string is logged and starts nothing.
 */
export function dispatchCron(
  cron: string,
  jobs: Readonly<Record<CronJob, () => Promise<unknown>>>,
  waitUntil: (promise: Promise<unknown>) => void,
  log: (line: string) => void,
): readonly CronJob[] {
  const names = Object.hasOwn(CRON_SCHEDULE, cron) ? CRON_SCHEDULE[cron] : undefined;
  if (!names) {
    log(`[cron] unknown cron "${cron}"; no jobs run`);
    return [];
  }
  for (const name of names) waitUntil(jobs[name]());
  return names;
}

// ─── Dead-man check ──────────────────────────────────────────────────────────

/** Gap between "still offline" reminders, measured from the last sent message. */
export const DEADMAN_REMINDER_MS = 60 * 60 * 1000;
/** A send that has not answered by then is aborted and counts as failed. */
export const DEADMAN_SEND_TIMEOUT_MS = 10_000;
/** Most sources one run evaluates. One more row is read to detect overflow. */
export const DEADMAN_SOURCE_LIMIT = 100;
/** KV key prefix for per-source alert state. */
export const DEADMAN_STATE_PREFIX = "deadman:v1:";

const NTFY_BASE_URL = "https://ntfy.sh/";

/**
 * The run's only D1 statement: one bounded read, joined to the owner's
 * timezone. Null heartbeats (never pushed) and the demo user are excluded
 * before the LIMIT, so neither can crowd out a real source. LEFT JOIN because a
 * user with no settings row still gets alerts (in UTC). Bound: the demo user id.
 */
export const DEADMAN_SOURCES_SQL =
  "SELECT s.id AS id, s.label AS label, s.last_seen_at AS last_seen_at, us.timezone AS timezone " +
  "FROM lab_sources AS s " +
  "LEFT JOIN user_settings AS us ON us.user_id = s.user_id " +
  "WHERE s.last_seen_at IS NOT NULL AND s.user_id <> ? " +
  "ORDER BY s.id " +
  `LIMIT ${DEADMAN_SOURCE_LIMIT + 1}`;

/** Minimal structural D1 surface (satisfied by the Workers `D1Database`). */
export interface DeadmanD1 {
  prepare(query: string): {
    bind(...values: unknown[]): { all(): Promise<{ results: unknown[] }> };
  };
}

/** Minimal structural KV surface (satisfied by the Workers `KVNamespace`). */
export interface DeadmanKV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface DeadmanRequestInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export type DeadmanFetch = (
  url: string,
  init: DeadmanRequestInit,
) => Promise<{ ok: boolean; status: number }>;

export interface DeadmanLog {
  info(line: string): void;
  error(line: string): void;
}

/** Everything the check touches, injected so the script can fake it. */
export interface DeadmanDeps {
  db: DeadmanD1;
  kv: DeadmanKV;
  fetch: DeadmanFetch;
  /** The run's clock, in ms epoch. Read once per run. */
  now: () => number;
  /** Run `fn` after `ms`; returns a cancel function. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** `DEADMAN_NTFY_TOPIC`. Unset or empty: the run logs one line and sends nothing. */
  topic: string | undefined;
  /** Sources of this user never alert (the public demo's seeded lab). */
  demoUserId: string;
  log: DeadmanLog;
}

/** One message to ntfy.sh. Priority 5 is ntfy's "urgent", 3 its "default". */
export interface DeadmanMessage {
  title: "Lab offline" | "Lab still offline" | "Lab back online";
  priority: 5 | 3;
  body: string;
}

interface SourceRow {
  id: string;
  label: string;
  lastSeenAt: number;
  timezone: string | null;
}

/** What KV holds while a source has an alert outstanding. */
interface AlertState {
  /** The stale `last_seen_at` seen when the first offline alert was sent. */
  staleLastSeenAt: number;
  /** When the last message (alert or reminder) was sent. */
  lastSentAt: number;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseSourceRow(raw: unknown): SourceRow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || typeof row.label !== "string") return null;
  if (!isFiniteNumber(row.last_seen_at)) return null;
  const timezone = typeof row.timezone === "string" && row.timezone !== "" ? row.timezone : null;
  return { id: row.id, label: row.label, lastSeenAt: row.last_seen_at, timezone };
}

function parseState(raw: string | null): AlertState | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const state = value as Record<string, unknown>;
    if (!isFiniteNumber(state.staleLastSeenAt) || !isFiniteNumber(state.lastSentAt)) return null;
    return { staleLastSeenAt: state.staleLastSeenAt, lastSentAt: state.lastSentAt };
  } catch {
    return null;
  }
}

/** An error's name only, never its message (which can carry the request URL). */
function errorName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : "Error";
}

function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** `2026-12-21 01:28 Asia/Manila`; UTC when the zone is unset or not a real IANA name. */
export function formatLocalTime(epochMs: number, timezone: string | null): string {
  const zone = timezone !== null && isValidTimeZone(timezone) ? timezone : "UTC";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "??";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} ${zone}`;
}

function minutes(n: number): string {
  return n === 1 ? "1 minute" : `${n} minutes`;
}

function offlineMessage(kind: "first" | "reminder", source: SourceRow, now: number): DeadmanMessage {
  const ago = Math.floor((now - source.lastSeenAt) / 60_000);
  return {
    title: kind === "first" ? "Lab offline" : "Lab still offline",
    priority: 5,
    body:
      `${source.label} was last seen ${minutes(ago)} ago, ` +
      `at ${formatLocalTime(source.lastSeenAt, source.timezone)}.`,
  };
}

function recoveryMessage(source: SourceRow, state: AlertState): DeadmanMessage {
  const outage = Math.max(0, Math.floor((source.lastSeenAt - state.staleLastSeenAt) / 60_000));
  return {
    title: "Lab back online",
    priority: 3,
    body: `${source.label} is back online after ${minutes(outage)} offline.`,
  };
}

/** Wrap a log so no line can carry the topic, whatever produced it. */
function redacting(log: DeadmanLog, topic: string): DeadmanLog {
  const scrub = (line: string): string => line.split(topic).join("[topic]");
  return { info: (line) => log.info(scrub(line)), error: (line) => log.error(scrub(line)) };
}

/** POST one message to ntfy.sh. Never throws; a failure comes back as a reason. */
async function send(
  deps: DeadmanDeps,
  topic: string,
  message: DeadmanMessage,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const controller = new AbortController();
  const cancel = deps.schedule(() => controller.abort(), DEADMAN_SEND_TIMEOUT_MS);
  try {
    const res = await deps.fetch(NTFY_BASE_URL + encodeURIComponent(topic), {
      method: "POST",
      headers: {
        Title: message.title,
        Priority: String(message.priority),
        "Content-Type": "text/plain; charset=utf-8",
      },
      body: message.body,
      signal: controller.signal,
    });
    return res.ok ? { ok: true } : { ok: false, reason: `HTTP ${res.status}` };
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, reason: `timed out after ${DEADMAN_SEND_TIMEOUT_MS / 1000} s` };
    }
    return { ok: false, reason: `network error (${errorName(err)})` };
  } finally {
    cancel();
  }
}

async function evaluateSource(
  deps: DeadmanDeps,
  log: DeadmanLog,
  topic: string,
  source: SourceRow,
  now: number,
): Promise<void> {
  const key = DEADMAN_STATE_PREFIX + source.id;

  let rawState: string | null;
  try {
    rawState = await deps.kv.get(key);
  } catch (err) {
    log.error(`[deadman] state read failed for source ${source.id} (${errorName(err)}); skipped this run`);
    return;
  }
  const state = parseState(rawState);
  if (rawState !== null && state === null) {
    log.error(`[deadman] state for source ${source.id} is unreadable; treated as no alert`);
  }

  if (labFreshness(source.lastSeenAt, now) === "offline") {
    if (state !== null && now - state.lastSentAt < DEADMAN_REMINDER_MS) return;
    const message = offlineMessage(state === null ? "first" : "reminder", source, now);
    const sent = await send(deps, topic, message);
    if (!sent.ok) {
      log.error(`[deadman] "${message.title}" for source ${source.id} not sent (${sent.reason}); retried next run if still due`);
      return;
    }
    log.info(`[deadman] sent "${message.title}" for source ${source.id}`);
    const next: AlertState = {
      staleLastSeenAt: state === null ? source.lastSeenAt : state.staleLastSeenAt,
      lastSentAt: now,
    };
    try {
      await deps.kv.put(key, JSON.stringify(next));
    } catch (err) {
      log.error(`[deadman] state write failed for source ${source.id} (${errorName(err)}); a later run may repeat the message`);
    }
    return;
  }

  // Not offline by labFreshness. Only an outstanding alert needs an answer: a
  // source that recovered before anything was sent produces no message.
  if (state === null) return;
  const message = recoveryMessage(source, state);
  const sent = await send(deps, topic, message);
  if (!sent.ok) {
    log.error(`[deadman] "${message.title}" for source ${source.id} not sent (${sent.reason}); retried next run if still due`);
    return;
  }
  log.info(`[deadman] sent "${message.title}" for source ${source.id}`);
  try {
    await deps.kv.delete(key);
  } catch (err) {
    log.error(`[deadman] state delete failed for source ${source.id} (${errorName(err)}); a later run may repeat the message`);
  }
}

async function runCheck(deps: DeadmanDeps): Promise<void> {
  const topic = deps.topic?.trim() ?? "";
  if (topic === "") {
    deps.log.error("[deadman] DEADMAN_NTFY_TOPIC is not set; no alerts sent");
    return;
  }
  const log = redacting(deps.log, topic);

  let rows: unknown[];
  try {
    rows = (await deps.db.prepare(DEADMAN_SOURCES_SQL).bind(deps.demoUserId).all()).results;
  } catch (err) {
    log.error(`[deadman] source read failed (${errorName(err)}); no alerts this run`);
    return;
  }
  if (rows.length > DEADMAN_SOURCE_LIMIT) {
    log.error(
      `[deadman] more than ${DEADMAN_SOURCE_LIMIT} eligible lab sources; checked the first ${DEADMAN_SOURCE_LIMIT}`,
    );
  }

  const now = deps.now();
  for (const raw of rows.slice(0, DEADMAN_SOURCE_LIMIT)) {
    const source = parseSourceRow(raw);
    if (source === null) {
      log.error("[deadman] skipped a malformed source row");
      continue;
    }
    try {
      await evaluateSource(deps, log, topic, source, now);
    } catch (err) {
      log.error(`[deadman] check failed for source ${source.id} (${errorName(err)})`);
    }
  }
}

/** Run one dead-man check. Never rejects: every failure is logged and contained. */
export async function checkDeadman(deps: DeadmanDeps): Promise<void> {
  try {
    await runCheck(deps);
  } catch (err) {
    try {
      deps.log.error(`[deadman] check failed (${errorName(err)})`);
    } catch {
      // Nothing left to report through.
    }
  }
}

/**
 * The bindings the check reads. `DEADMAN_NTFY_TOPIC` is a Worker secret (set
 * with `wrangler secret put`), typed here rather than in `env.ts` so the check
 * keeps its whole contract in one file; the Worker's `Bindings` satisfies this.
 */
export interface DeadmanEnv {
  DB: D1Database;
  CACHE: KVNamespace;
  DEADMAN_NTFY_TOPIC?: string;
}

/**
 * The Worker entry point for the 5-minute cron. The clock is the trigger's
 * `scheduledTime`, which sits on the 5-minute grid, so "60 minutes since the
 * last message" is not thrown off by a run that starts a second late.
 */
export function runDeadmanCheck(env: DeadmanEnv, demoUserId: string, scheduledTime: number): Promise<void> {
  return checkDeadman({
    db: env.DB,
    kv: env.CACHE,
    fetch: (url, init) => fetch(url, init),
    now: () => scheduledTime,
    schedule: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      return () => clearTimeout(handle);
    },
    topic: env.DEADMAN_NTFY_TOPIC,
    demoUserId,
    log: { info: (line) => console.log(line), error: (line) => console.error(line) },
  });
}
