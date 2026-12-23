/**
 * Dead-man alerting for homelab sources, and the cron dispatch that keeps it on
 * its own schedule.
 *
 * Contract: ../integrations/homelab-telemetry.md, Phase 3 (D8, D14). Every other
 * alert runs on the home server itself, so when that server stops nothing says
 * so. This check runs outside the home: every 5 minutes it reads each source's
 * `last_seen_at` from D1 and, through ntfy.sh (not the self-hosted ntfy, which
 * dies with the server), sends "Lab offline" once the source crosses the
 * offline band, "Lab still offline" hourly while it stays there, and
 * "Lab back online" once when it returns.
 *
 * - **Threshold** is `labFreshness` from `@central-command/types`, the same
 *   15-minute band the card shows, so the phone and the dashboard never disagree.
 * - **State** per source is a row in `lab_alert_states` (D1, migration 0034),
 *   read in the run's one query and written only when a message was sent or the
 *   state is cleared. D1, not KV: KV reads are eventually consistent, and a
 *   stale read would repeat an alert.
 * - **Capacity** is 10 eligible sources, which keeps a run within the Workers
 *   Free plan's 50 outgoing requests (at most 10 here), and the D1 writes stay
 *   small. Ten sources offline all day can exceed anonymous ntfy.sh's 250
 *   messages a day (an accepted limit): a 429 is a failed send and is retried,
 *   and `DEADMAN_NTFY_TOKEN` lifts the limit.
 * - **Failure is retried by doing nothing.** A failed send writes no state, so
 *   the next run re-evaluates the source against its heartbeat and sends again
 *   only if the message is still due.
 * - **The topic is a secret** (`DEADMAN_NTFY_TOPIC`; anyone who knows it can
 *   read and post). It goes only in the JSON body of a POST to the fixed
 *   `https://ntfy.sh/`, never in a URL, and never into a log line: errors are
 *   logged by name and category only, never by message, and every line is also
 *   scrubbed of the topic and the optional `DEADMAN_NTFY_TOKEN` as a backstop.
 *
 * DEPENDENCY-FREE ON PURPOSE. Like `services/gaming-queries.ts`, this module is
 * also loaded directly by Node (native type stripping) in
 * `scripts/check-deadman.ts`, which drives it with fake D1, fetch and clock.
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

/**
 * A reminder is due at the first check at least this long after the last
 * successful send. With on-time 5-minute checks that is the hourly tick; the 3
 * minutes of slack mean a run or send up to 3 minutes late doesn't push the
 * reminder to the next tick, 65 minutes on.
 */
export const DEADMAN_REMINDER_MS = 57 * 60 * 1000;
/** A send that has not answered by then is aborted and counts as failed. */
export const DEADMAN_SEND_TIMEOUT_MS = 10_000;
/** Most sources one run evaluates. One more row is read to detect overflow. */
export const DEADMAN_SOURCE_LIMIT = 10;
/** ntfy.sh's JSON publish endpoint. The topic travels in the body, never here. */
export const NTFY_PUBLISH_URL = "https://ntfy.sh/";

/**
 * The run's only read: one bounded query, joined to the owner's timezone and the
 * source's alert state. Null heartbeats (never pushed) and the demo user are
 * excluded before the LIMIT, so neither can crowd out a real source. LEFT JOINs
 * because a user with no settings row still gets alerts (in UTC) and a source
 * with no alert outstanding has no state row. Bound: the demo user id.
 */
export const DEADMAN_SOURCES_SQL =
  "SELECT s.id AS id, s.label AS label, s.last_seen_at AS last_seen_at, " +
  "us.timezone AS timezone, a.state AS state " +
  "FROM lab_sources AS s " +
  "LEFT JOIN user_settings AS us ON us.user_id = s.user_id " +
  "LEFT JOIN lab_alert_states AS a ON a.source_id = s.id " +
  "WHERE s.last_seen_at IS NOT NULL AND s.user_id <> ? " +
  "ORDER BY s.id " +
  `LIMIT ${DEADMAN_SOURCE_LIMIT + 1}`;

/** Record an alert or reminder. Bound: source id, state JSON, sent at. */
export const DEADMAN_UPSERT_SQL =
  "INSERT INTO lab_alert_states (source_id, state, updated_at) VALUES (?, ?, ?) " +
  "ON CONFLICT (source_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at";

/** Clear a source's alert after the recovery message. Bound: source id. */
export const DEADMAN_DELETE_SQL = "DELETE FROM lab_alert_states WHERE source_id = ?";

/** Minimal structural D1 surface (satisfied by the Workers `D1Database`). */
export interface DeadmanD1 {
  prepare(query: string): {
    bind(...values: unknown[]): {
      all(): Promise<{ results: unknown[] }>;
      run(): Promise<unknown>;
    };
  };
}

export interface DeadmanRequestInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  redirect: "manual";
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
  fetch: DeadmanFetch;
  /** The real clock, in ms epoch: read once right after the D1 read, and after each send. */
  now: () => number;
  /** Run `fn` after `ms`; returns a cancel function. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** `DEADMAN_NTFY_TOPIC`. Unset or empty: the run logs one line and sends nothing. */
  topic: string | undefined;
  /** `DEADMAN_NTFY_TOKEN`, optional. Set and non-empty: sent as `Authorization: Bearer`. */
  token: string | undefined;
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
  /** The raw `lab_alert_states.state`, or null when no alert is outstanding. */
  state: string | null;
}

/** What `lab_alert_states.state` holds while a source has an alert outstanding. */
interface AlertState {
  /** The stale `last_seen_at` seen when the first offline alert was sent. */
  staleLastSeenAt: number;
  /** When the last message (alert or reminder) was successfully sent. */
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
  // A non-string state (SQLite does not enforce the column type) is kept as
  // text so it fails to decode below and the source is skipped, not re-alerted.
  const state = row.state === null || row.state === undefined ? null : String(row.state);
  return { id: row.id, label: row.label, lastSeenAt: row.last_seen_at, timezone, state };
}

/** Decode a state row; null when it is not valid JSON of the right shape. */
function decodeState(raw: string): AlertState | null {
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

/** An error's name only, never its message (which can carry request details). */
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

/** Wrap a log so no line can carry a secret, whatever produced it. */
function redacting(log: DeadmanLog, secrets: readonly string[]): DeadmanLog {
  const scrub = (line: string): string =>
    secrets.reduce((text, secret) => text.split(secret).join("[redacted]"), line);
  return { info: (line) => log.info(scrub(line)), error: (line) => log.error(scrub(line)) };
}

/**
 * Publish one message as JSON to ntfy.sh. Never throws; a failure comes back as
 * a reason. Redirects are never followed (`redirect: "manual"`): a 3xx is a
 * failure, so the body can't be forwarded elsewhere and a redirected GET can't
 * pass for an accepted message.
 */
async function send(
  deps: DeadmanDeps,
  topic: string,
  token: string,
  message: DeadmanMessage,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== "") headers.Authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const cancel = deps.schedule(() => controller.abort(), DEADMAN_SEND_TIMEOUT_MS);
  try {
    const res = await deps.fetch(NTFY_PUBLISH_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ topic, title: message.title, message: message.body, priority: message.priority }),
      redirect: "manual",
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, reason: `redirect HTTP ${res.status}, not followed` };
    }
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
  secrets: { topic: string; token: string },
  source: SourceRow,
  now: number,
): Promise<void> {
  let state: AlertState | null = null;
  if (source.state !== null) {
    state = decodeState(source.state);
    if (state === null) {
      log.error(`[deadman] alert state for source ${source.id} can't be decoded; skipped this run, row left as is`);
      return;
    }
  }

  if (labFreshness(source.lastSeenAt, now) === "offline") {
    if (state !== null && now - state.lastSentAt < DEADMAN_REMINDER_MS) return;
    const message = offlineMessage(state === null ? "first" : "reminder", source, now);
    const sent = await send(deps, secrets.topic, secrets.token, message);
    if (!sent.ok) {
      log.error(`[deadman] "${message.title}" for source ${source.id} not sent (${sent.reason}); retried next run if still due`);
      return;
    }
    const sentAt = deps.now();
    log.info(`[deadman] sent "${message.title}" for source ${source.id}`);
    const next: AlertState = {
      staleLastSeenAt: state === null ? source.lastSeenAt : state.staleLastSeenAt,
      lastSentAt: sentAt,
    };
    try {
      await deps.db.prepare(DEADMAN_UPSERT_SQL).bind(source.id, JSON.stringify(next), sentAt).run();
    } catch (err) {
      log.error(`[deadman] state write failed for source ${source.id} (${errorName(err)}); a later run may repeat the message`);
    }
    return;
  }

  // Not offline by labFreshness. Only an outstanding alert needs an answer: a
  // source that recovered before anything was sent produces no message.
  if (state === null) return;
  const message = recoveryMessage(source, state);
  const sent = await send(deps, secrets.topic, secrets.token, message);
  if (!sent.ok) {
    log.error(`[deadman] "${message.title}" for source ${source.id} not sent (${sent.reason}); retried next run if still due`);
    return;
  }
  log.info(`[deadman] sent "${message.title}" for source ${source.id}`);
  try {
    await deps.db.prepare(DEADMAN_DELETE_SQL).bind(source.id).run();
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
  const token = deps.token?.trim() ?? "";
  const log = redacting(deps.log, token === "" ? [topic] : [topic, token]);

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

  // Every source is judged against the clock at the read, not after earlier
  // publishes: a heartbeat that lands mid-run can't make a later source look
  // older than it was when its row was read. Each send still records its own
  // completion time as `lastSentAt`.
  const readAt = deps.now();
  for (const raw of rows.slice(0, DEADMAN_SOURCE_LIMIT)) {
    const source = parseSourceRow(raw);
    if (source === null) {
      log.error("[deadman] skipped a malformed source row");
      continue;
    }
    try {
      await evaluateSource(deps, log, { topic, token }, source, readAt);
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
 * The bindings the check reads. `DEADMAN_NTFY_TOPIC` and the optional
 * `DEADMAN_NTFY_TOKEN` are Worker secrets (set with `wrangler secret put`),
 * typed here rather than in `env.ts` so the check keeps its whole contract in
 * one file; the Worker's `Bindings` satisfies this.
 */
export interface DeadmanEnv {
  DB: D1Database;
  DEADMAN_NTFY_TOPIC?: string;
  DEADMAN_NTFY_TOKEN?: string;
}

/** The Worker entry point for the 5-minute cron. Uses the real clock throughout. */
export function runDeadmanCheck(env: DeadmanEnv, demoUserId: string): Promise<void> {
  return checkDeadman({
    db: env.DB,
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    schedule: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      return () => clearTimeout(handle);
    },
    topic: env.DEADMAN_NTFY_TOPIC,
    token: env.DEADMAN_NTFY_TOKEN,
    demoUserId,
    log: { info: (line) => console.log(line), error: (line) => console.error(line) },
  });
}
