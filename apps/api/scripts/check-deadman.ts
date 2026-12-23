/**
 * Deterministic check of the homelab dead-man alert (STU-88,
 * src/workers/deadman-cron.ts): one named scenario per acceptance criterion.
 *
 * It drives the shipped module — not a copy — with fakes for D1, fetch and the
 * clock. The SQL-level criteria (which sources are eligible, id order, the
 * 11-row bound, the state upsert and delete, no write on a quiet run) also run
 * against a LOCAL in-memory D1 built from packages/db/migrations and
 * seed-demo.sql through `getPlatformProxy` (`persist: false`,
 * `remoteBindings: false`: nothing touches Cloudflare). The cron wiring, the D1
 * failure path and the `GET /api/lab` privacy check load the built Worker
 * bundle, so run `pnpm build` first (CI runs this after it):
 *
 *   pnpm build
 *   pnpm --filter @central-command/api check:deadman
 *
 * Run with Node ≥ 22.18 (native type stripping). No network: the global fetch
 * is replaced while the built Worker runs, and every request off localhost is
 * answered by the fake.
 */
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { LAB_OFFLINE_AFTER_MS } from "@central-command/types";
import { DEMO_USER_ID } from "../src/demo/constants.ts";
import {
  CRON_SCHEDULE,
  DEADMAN_CRON,
  DEADMAN_DELETE_SQL,
  DEADMAN_REMINDER_MS,
  DEADMAN_SOURCES_SQL,
  DEADMAN_UPSERT_SQL,
  NTFY_PUBLISH_URL,
  checkDeadman,
  dispatchCron,
  type CronJob,
  type DeadmanD1,
  type DeadmanDeps,
  type DeadmanFetch,
} from "../src/workers/deadman-cron.ts";

// No @types/node in this repo (and no new dependency for a dev script): declare
// the globals used and type the one Node module loaded.
declare const process: { exitCode: number | undefined; env: Record<string, string | undefined> };
declare global {
  interface ImportMeta {
    url: string;
  }
}
interface FsLike {
  readFile(path: URL, encoding: "utf8"): Promise<string>;
  readdir(path: URL, options?: { recursive: true }): Promise<string[]>;
  stat(path: URL): Promise<{ mtimeMs: number }>;
}
const FS_MODULE: string = "node:fs/promises";
const fs = (await import(FS_MODULE)) as FsLike;

const TOPIC = "Tq7Xk2Lm9Vb4Nc8Rz1Wy6Pd3Hs5Fj0Ga";
const TOKEN = "tk_Hc4Ub8Ze2Rm6Wq1Yp9Lx3Nv7Js5Df0Ag";
const MIN = 60_000;
/** On the 5-minute grid: 2026-12-21 17:30 UTC = 2026-12-22 01:30 in Manila. */
const T0 = Date.UTC(2026, 11, 21, 17, 30);
const OWNER_TZ = "Asia/Manila";
const DAILY: readonly CronJob[] = [
  "riotRefresh",
  "calendarRenewal",
  "notificationPrune",
  "linearRefresh",
  "slackRefresh",
  "trelloRefresh",
  "tasksSync",
];
/** apps/api/package.json before STU-88. The check must not add to it. */
const BASELINE_DEPENDENCIES = [
  "@central-command/db",
  "@central-command/types",
  "@central-command/utils",
  "drizzle-orm",
  "fast-xml-parser",
  "hono",
  "jose",
  "uuid",
];
const BASELINE_DEV_DEPENDENCIES = ["@cloudflare/workers-types", "typescript", "wrangler"];

// ─── Reporting ───────────────────────────────────────────────────────────────

let failures = 0;
const results: { name: string; ok: boolean }[] = [];
/** Every log line any scenario captured, for the secret-privacy assertion. */
const allLogs: string[] = [];
/** Measurements printed at the end (not assertions). */
const notes: string[] = [];

function check(ok: boolean, message: string): void {
  if (ok) {
    console.log(`  ok    ${message}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${message}`);
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
  console.log(`\n== ${name} ==`);
  const before = failures;
  try {
    await fn();
  } catch (err) {
    check(false, `scenario threw ${errorText(err)}`);
  }
  results.push({ name, ok: failures === before });
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const noSecret = (lines: readonly string[]): boolean =>
  lines.every((l) => !l.includes(TOPIC) && !l.includes(TOKEN));

// ─── Fakes ───────────────────────────────────────────────────────────────────

interface Source {
  id: string;
  label: string;
  last_seen_at: number | null;
  timezone: string | null;
}

function src(id: string, lastSeenAt: number | null, label = "Homelab", timezone: string | null = OWNER_TZ): Source {
  return { id, label, last_seen_at: lastSeenAt, timezone };
}

/**
 * Fake D1. `all()` answers the source read with `sources` joined to `states`
 * (the eligibility filter itself is tested on the local D1); `run()` applies
 * the shipped upsert and delete to `states`, or fails for the ids listed.
 */
class FakeD1 implements DeadmanD1 {
  sources: Source[] = [];
  states = new Map<string, string>();
  failRead = false;
  failUpsert = new Set<string>();
  failDelete = new Set<string>();
  reads: { sql: string; params: unknown[] }[] = [];
  writes: { sql: string; params: unknown[] }[] = [];
  private readonly events: string[];
  constructor(events: string[]) {
    this.events = events;
  }
  prepare(sql: string) {
    return {
      bind: (...params: unknown[]) => ({
        all: async (): Promise<{ results: unknown[] }> => {
          this.reads.push({ sql, params });
          if (this.failRead) throw new Error(`D1_ERROR: network lost (${TOPIC} ${TOKEN})`);
          return { results: this.sources.map((s) => ({ ...s, state: this.states.get(s.id) ?? null })) };
        },
        run: async (): Promise<unknown> => {
          this.writes.push({ sql, params });
          const id = String(params[0]);
          if (sql === DEADMAN_UPSERT_SQL) {
            this.events.push(`upsert ${id}`);
            if (this.failUpsert.has(id)) throw new Error(`D1_ERROR: upsert failed (${TOPIC})`);
            this.states.set(id, String(params[1]));
          } else if (sql === DEADMAN_DELETE_SQL) {
            this.events.push(`delete ${id}`);
            if (this.failDelete.has(id)) throw new Error(`D1_ERROR: delete failed (${TOPIC})`);
            this.states.delete(id);
          } else {
            throw new Error(`unexpected write: ${sql}`);
          }
          return { success: true };
        },
      }),
    };
  }
}

type Reply = "ok" | "500" | "429" | "302" | "307" | "throw" | "hang";

interface Sent {
  url: string;
  method: string;
  redirect: string;
  headers: Record<string, string>;
  rawBody: string;
  topic: unknown;
  title: unknown;
  priority: unknown;
  message: string;
  at: number;
}

interface Timer {
  ms: number;
  fn: () => void;
  cancelled: boolean;
}

interface Harness {
  deps: DeadmanDeps;
  d1: FakeD1;
  /** Requests answered 2xx. */
  sent: Sent[];
  /** Every request made, whatever the reply. */
  attempts: Sent[];
  /** Replies for the next requests, in order; "ok" once empty. */
  replies: Reply[];
  /** How far the clock moves while a request is in flight. */
  sendTakesMs: number;
  logs: string[];
  timers: Timer[];
  events: string[];
  now: number;
  run(): Promise<void>;
}

/** `harness()` uses the test topic; `harness(undefined)` is an unset secret. */
function harness(...args: [topic?: string | undefined, token?: string | undefined]): Harness {
  const topic = args.length === 0 ? TOPIC : args[0];
  const events: string[] = [];
  const h: Harness = {
    deps: undefined as unknown as DeadmanDeps,
    d1: new FakeD1(events),
    sent: [],
    attempts: [],
    replies: [],
    sendTakesMs: 0,
    logs: [],
    timers: [],
    events,
    now: T0,
    run: () => checkDeadman(h.deps),
  };
  const push = (level: string) => (line: string) => {
    h.logs.push(`${level} ${line}`);
    allLogs.push(line);
  };
  const fakeFetch: DeadmanFetch = (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    const request: Sent = {
      url,
      method: init.method,
      redirect: init.redirect,
      headers: init.headers,
      rawBody: init.body,
      topic: body.topic,
      title: body.title,
      priority: body.priority,
      message: typeof body.message === "string" ? body.message : "",
      at: h.now,
    };
    h.attempts.push(request);
    events.push(`fetch ${String(request.title)}`);
    h.now += h.sendTakesMs;
    const reply = h.replies.shift() ?? "ok";
    if (reply === "throw") return Promise.reject(new TypeError(`fetch failed: ${init.body}`));
    if (reply === "hang") {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () =>
          reject(new DOMException(`The operation was aborted: ${init.body}`, "AbortError")),
        );
      });
    }
    if (reply !== "ok") return Promise.resolve({ ok: false, status: Number(reply) });
    h.sent.push(request);
    return Promise.resolve({ ok: true, status: 200 });
  };
  h.deps = {
    db: h.d1,
    fetch: fakeFetch,
    now: () => h.now,
    schedule: (fn, ms) => {
      const timer: Timer = { ms, fn, cancelled: false };
      h.timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    topic,
    token: args[1],
    demoUserId: DEMO_USER_ID,
    log: { info: push("info"), error: push("error") },
  };
  return h;
}

/** Run at `at`; returns what this run sent, attempted, wrote and logged. */
async function runAt(h: Harness, at: number) {
  h.now = at;
  const sent = h.sent.length;
  const attempts = h.attempts.length;
  const writes = h.d1.writes.length;
  const logs = h.logs.length;
  await h.run();
  return {
    sent: h.sent.slice(sent),
    attempts: h.attempts.slice(attempts),
    writes: h.d1.writes.slice(writes).map((w) => `${w.sql === DEADMAN_UPSERT_SQL ? "upsert" : "delete"} ${String(w.params[0])}`),
    logs: h.logs.slice(logs),
  };
}

function state(h: Harness, id: string): unknown {
  const raw = h.d1.states.get(id);
  return raw === undefined ? undefined : JSON.parse(raw);
}

// ─── Local D1 and the built Worker ───────────────────────────────────────────

interface WorkerBundle {
  default: {
    fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>;
    scheduled(controller: unknown, env: unknown, ctx: unknown): Promise<void>;
  };
}

const apiDir = new URL("../", import.meta.url);
const distUrl = new URL("dist/index.js", apiDir);

async function newestMtime(dir: URL): Promise<number> {
  let newest = 0;
  for (const file of await fs.readdir(dir, { recursive: true })) {
    if (!file.endsWith(".ts") || file.includes("node_modules")) continue;
    newest = Math.max(newest, (await fs.stat(new URL(file, dir))).mtimeMs);
  }
  return newest;
}

async function loadBundle(): Promise<WorkerBundle> {
  const built = (await fs.stat(distUrl).catch(() => null))?.mtimeMs ?? 0;
  const sources = Math.max(
    await newestMtime(new URL("src/", apiDir)),
    await newestMtime(new URL("../../packages/types/src/", apiDir)),
    await newestMtime(new URL("../../packages/utils/src/", apiDir)),
    await newestMtime(new URL("../../packages/db/", apiDir)),
  );
  if (built === 0 || built < sources) {
    throw new Error("apps/api/dist/index.js is missing or older than the source: run `pnpm build` first");
  }
  const spec: string = distUrl.href;
  return (await import(spec)) as WorkerBundle;
}

async function applySqlFile(db: D1Database, file: URL): Promise<void> {
  for (const statement of unstable_splitSqlQuery(await fs.readFile(file, "utf8"))) {
    await db.prepare(statement).run();
  }
}

async function buildLocalD1(db: D1Database): Promise<void> {
  const migrations = new URL("../../packages/db/migrations/", apiDir);
  const files = (await fs.readdir(migrations)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) await applySqlFile(db, new URL(file, migrations));
  await applySqlFile(db, new URL("../../packages/db/seed-demo.sql", apiDir));
}

async function addUser(db: D1Database, id: string, timezone: string | null): Promise<void> {
  await db.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").bind(id, `${id}@example.test`, 0).run();
  if (timezone !== null) {
    await db
      .prepare("INSERT INTO user_settings (user_id, timezone, created_at, updated_at) VALUES (?, ?, 0, 0)")
      .bind(id, timezone)
      .run();
  }
}

async function addSource(db: D1Database, id: string, userId: string, label: string, lastSeenAt: number | null): Promise<void> {
  await db
    .prepare(
      "INSERT INTO lab_sources (id, user_id, label, token_hash, created_at, rotated_at, last_seen_at, agent_version) " +
        "VALUES (?, ?, ?, ?, 0, NULL, ?, NULL)",
    )
    .bind(id, userId, label, `hash-${id}`, lastSeenAt)
    .run();
}

async function clearSources(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM lab_alert_states").run();
  await db.prepare("DELETE FROM lab_sources WHERE user_id <> ?").bind(DEMO_USER_ID).run();
}

async function stateRows(db: D1Database): Promise<{ source_id: string; state: string }[]> {
  const { results } = await db
    .prepare("SELECT source_id, state FROM lab_alert_states ORDER BY source_id")
    .all<{ source_id: string; state: string }>();
  return results;
}

interface RecordedCall {
  sql: string;
  params: unknown[];
  kind: "all" | "run";
  rowsRead: number;
  rowsWritten: number;
}

/** A harness whose D1 is the real local database, with every call recorded. */
function realHarness(db: D1Database, now: number) {
  const h = harness();
  h.now = now;
  const calls: RecordedCall[] = [];
  h.deps.db = {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => ({
        all: async () => {
          const result = await db.prepare(sql).bind(...params).all();
          calls.push({ sql, params, kind: "all", rowsRead: result.meta.rows_read, rowsWritten: result.meta.rows_written });
          return result;
        },
        run: async () => {
          const result = await db.prepare(sql).bind(...params).run();
          calls.push({ sql, params, kind: "run", rowsRead: result.meta.rows_read, rowsWritten: result.meta.rows_written });
          return result;
        },
      }),
    }),
  };
  return { h, calls };
}

/** A binding that records every use; the dead-man check must make none. */
function kvSpy(calls: string[]) {
  const record = (op: string) => async (key: string) => {
    calls.push(`${op} ${key}`);
    return null;
  };
  return { get: record("get"), put: record("put"), delete: record("delete"), list: record("list"), getWithMetadata: record("getWithMetadata") };
}

/** Swap console and the global fetch while the built Worker runs. */
async function inWorker<T>(fn: () => Promise<T>) {
  const lines: string[] = [];
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error, fetch: globalThis.fetch };
  const capture = (...args: unknown[]) => {
    const line = args.map((a) => (typeof a === "string" ? a : errorText(a))).join(" ");
    lines.push(line);
    allLogs.push(line);
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const host = new URL(url).hostname;
    if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return saved.fetch(input, init);
    requests.push({ url, init });
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const value = await fn();
    return { value, lines, requests };
  } finally {
    console.log = saved.log;
    console.warn = saved.warn;
    console.error = saved.error;
    globalThis.fetch = saved.fetch;
  }
}

function workerCtx(promises: Promise<unknown>[]) {
  return {
    waitUntil: (promise: Promise<unknown>) => {
      promises.push(promise);
    },
    passThroughOnException: () => {},
    props: {},
  };
}

function ntfyRequests(requests: readonly { url: string }[]): number {
  return requests.filter((r) => r.url.startsWith("https://ntfy.sh")).length;
}

// ─── Scenarios ───────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Setting up a local in-memory D1 (migrations + seed-demo.sql) and the built Worker…");
  // Keep Miniflare's startup offline: without this it fetches request metadata
  // from https://workers.cloudflare.com/cf.json on a cold cache.
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  const bundle = await loadBundle();
  const proxy = await getPlatformProxy<{ DB: D1Database; CACHE: KVNamespace; APP_ORIGIN: string }>({
    configPath: decodeURIComponent(new URL("wrangler.toml", apiDir).pathname),
    persist: false,
    remoteBindings: false,
    envFiles: [],
  });
  const db = proxy.env.DB;
  try {
    await buildLocalD1(db);
    await runScenarios(bundle, db, proxy.env);
  } finally {
    await proxy.dispose();
  }

  console.log("\n== Summary ==");
  for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  for (const n of notes) console.log(`  note  ${n}`);
  console.log(failures === 0 ? "\nPASS" : `\nFAIL: ${failures} check(s) failed`);
  if (failures > 0) process.exitCode = 1;
}

async function runScenarios(
  bundle: WorkerBundle,
  db: D1Database,
  env: { DB: D1Database; CACHE: KVNamespace; APP_ORIGIN: string },
): Promise<void> {
  // ── AC1 ────────────────────────────────────────────────────────────────────
  await scenario("AC1: each cron string dispatches to the expected job set", async () => {
    const toml = await fs.readFile(new URL("wrangler.toml", apiDir), "utf8");
    const cronLine = /^crons\s*=\s*\[(.*)\]\s*$/m.exec(toml)?.[1] ?? "";
    const crons = [...cronLine.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    check(
      deepEqual([...crons].sort(), Object.keys(CRON_SCHEDULE).sort()),
      `wrangler.toml crons ${JSON.stringify(crons)} are exactly the dispatch table's`,
    );
    check(crons.includes(DEADMAN_CRON) && DEADMAN_CRON === "*/5 * * * *", "the 5-minute cron is configured");

    const expected: Record<string, readonly CronJob[]> = {
      "0 8 * * *": DAILY,
      "0 20 * * *": DAILY,
      "*/5 * * * *": ["deadmanCheck"],
    };
    for (const [cron, want] of Object.entries(expected)) {
      const called: CronJob[] = [];
      const jobs = {} as Record<CronJob, () => Promise<unknown>>;
      for (const name of [...DAILY, "deadmanCheck" as const]) {
        jobs[name] = async () => {
          called.push(name);
        };
      }
      let waited = 0;
      const logs: string[] = [];
      const started = dispatchCron(cron, jobs, () => (waited += 1), (l) => logs.push(l));
      check(deepEqual(started, want) && deepEqual(called, want), `"${cron}" runs ${JSON.stringify(want)}`);
      check(waited === want.length && logs.length === 0, `"${cron}" hands ${want.length} promise(s) to waitUntil, logs nothing`);
    }

    // The real handler, from the built Worker, on the local D1.
    await clearSources(db);
    await addUser(db, "user-cron", OWNER_TZ);
    await addSource(db, "cron-src", "user-cron", "Cron lab", Date.now() - 30 * MIN);
    const kvCalls: string[] = [];
    const workerEnv = { DB: db, CACHE: kvSpy(kvCalls), APP_ORIGIN: env.APP_ORIGIN, DEADMAN_NTFY_TOPIC: TOPIC };

    const deadman: Promise<unknown>[] = [];
    const run5 = await inWorker(async () => {
      await bundle.default.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry() {} }, workerEnv, workerCtx(deadman));
      await Promise.all(deadman);
    });
    check(deadman.length === 1, `built Worker: "*/5 * * * *" starts 1 job (started ${deadman.length})`);
    check(
      run5.requests.length === 1 && run5.requests[0]?.url === NTFY_PUBLISH_URL,
      `built Worker: "*/5 * * * *" publishes one message to ${NTFY_PUBLISH_URL} (${run5.requests.length} request(s))`,
    );
    check(run5.requests[0]?.init?.redirect === "manual", "built Worker: the publish does not follow redirects");
    check(deepEqual((await stateRows(db)).map((r) => r.source_id), ["cron-src"]), "built Worker: the alert state row was written");
    check(kvCalls.length === 0, `built Worker: the dead-man cron makes no KV call (${kvCalls.length})`);

    const daily: Promise<unknown>[] = [];
    const run8 = await inWorker(async () => {
      await bundle.default.scheduled({ cron: "0 8 * * *", scheduledTime: Date.now(), noRetry() {} }, workerEnv, workerCtx(daily));
      await Promise.allSettled(daily);
    });
    check(daily.length === DAILY.length, `built Worker: "0 8 * * *" starts ${DAILY.length} jobs (started ${daily.length})`);
    check(ntfyRequests(run8.requests) === 0, "built Worker: a daily cron sends no dead-man message");
    await clearSources(db);
  });

  await scenario("AC1: unknown cron logs and dispatches nothing", async () => {
    for (const cron of ["0 9 * * *", "", "constructor", "*/5  * * * *"]) {
      let ran = 0;
      let waited = 0;
      const logs: string[] = [];
      const jobs = {} as Record<CronJob, () => Promise<unknown>>;
      for (const name of [...DAILY, "deadmanCheck" as const]) {
        jobs[name] = async () => {
          ran += 1;
        };
      }
      const started = dispatchCron(cron, jobs, () => (waited += 1), (l) => logs.push(l));
      check(started.length === 0 && ran === 0 && waited === 0, `"${cron}" runs no job`);
      check(
        logs.length === 1 && logs[0] === `[cron] unknown cron "${cron}"; no jobs run`,
        `"${cron}" logs one line: ${JSON.stringify(logs)}`,
      );
    }
    const promises: Promise<unknown>[] = [];
    const run = await inWorker(() =>
      bundle.default.scheduled(
        { cron: "1 2 3 4 5", scheduledTime: Date.now(), noRetry() {} },
        { DB: db, CACHE: kvSpy([]), DEADMAN_NTFY_TOPIC: TOPIC },
        workerCtx(promises),
      ),
    );
    check(promises.length === 0 && run.requests.length === 0, "built Worker: unknown cron starts no job");
    check(
      deepEqual(run.lines, ['[cron] unknown cron "1 2 3 4 5"; no jobs run']),
      `built Worker: unknown cron logs one line: ${JSON.stringify(run.lines)}`,
    );
  });

  // ── AC2 ────────────────────────────────────────────────────────────────────
  await scenario("AC2: first offline alert honors the freshness threshold and records state", async () => {
    const cases: { label: string; timezone: string | null; time: string }[] = [
      { label: "owner timezone", timezone: OWNER_TZ, time: "2026-12-22 01:30 Asia/Manila" },
      { label: "UTC fallback (no timezone)", timezone: null, time: "2026-12-21 17:30 UTC" },
      { label: "UTC fallback (invalid timezone)", timezone: "Mars/Olympus_Mons", time: "2026-12-21 17:30 UTC" },
    ];
    for (const c of cases) {
      const h = harness();
      h.d1.sources = [src("src-1", T0, "Homelab", c.timezone)];
      const early = await runAt(h, T0 + LAB_OFFLINE_AFTER_MS - 1000);
      check(early.attempts.length === 0 && early.writes.length === 0, `${c.label}: 14 min 59 s sends nothing, makes no D1 state write`);

      const due = await runAt(h, T0 + LAB_OFFLINE_AFTER_MS);
      const m = due.sent[0];
      check(due.attempts.length === 1, `${c.label}: 15 min sends exactly one message`);
      check(m?.title === "Lab offline" && m.priority === 5, `${c.label}: title "Lab offline", priority 5`);
      const body = `Homelab was last seen 15 minutes ago, at ${c.time}.`;
      check(m?.message === body, `${c.label}: body ${JSON.stringify(m?.message)}`);
      check(
        deepEqual(due.writes, ["upsert src-1"]) &&
          deepEqual(state(h, "src-1"), { staleLastSeenAt: T0, lastSentAt: T0 + LAB_OFFLINE_AFTER_MS }),
        `${c.label}: the state row records the alert ${JSON.stringify(state(h, "src-1"))}`,
      );
      check(
        h.events.indexOf("fetch Lab offline") < h.events.indexOf("upsert src-1"),
        `${c.label}: state is written after the send succeeded`,
      );
      check(h.timers.length === 1 && h.timers.every((t) => t.cancelled), `${c.label}: the 10 s send timer was cleared`);
    }
  });

  await scenario("AC2: freshness is judged at the D1 read, not after earlier publishes", async () => {
    const h = harness();
    // At the read: src-1 is 20 min old (offline), src-2 is 14 min 55 s old (not yet offline).
    h.d1.sources = [src("src-1", T0 - 5 * MIN), src("src-2", T0 + 5 * 1000)];
    h.sendTakesMs = 10_000; // src-1's publish takes 10 s, so src-2 is 15 min 5 s old after it
    const r = await runAt(h, T0 + 15 * MIN);
    check(
      r.attempts.length === 1 && r.attempts[0]?.message.startsWith("Homelab was last seen 20 minutes ago") === true,
      `only src-1 alerts (${r.attempts.length} request(s))`,
    );
    check(deepEqual(r.writes, ["upsert src-1"]), `no state for src-2 ${JSON.stringify(r.writes)}`);
    check(
      deepEqual(state(h, "src-1"), { staleLastSeenAt: T0 - 5 * MIN, lastSentAt: T0 + 15 * MIN + 10_000 }),
      `src-1's lastSentAt is its own send completion time ${JSON.stringify(state(h, "src-1"))}`,
    );
  });

  // ── AC3 ────────────────────────────────────────────────────────────────────
  await scenario("AC3: reminders wait for the hourly check and runs in between write no state", async () => {
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    const alertAt = T0 + 15 * MIN;
    await runAt(h, alertAt);
    for (const offset of [5, 55]) {
      const r = await runAt(h, alertAt + offset * MIN);
      check(r.attempts.length === 0 && r.writes.length === 0, `+${offset} min: sends nothing, writes no state`);
    }
    const r60 = await runAt(h, alertAt + 60 * MIN);
    check(r60.sent.length === 1 && r60.sent[0]?.title === "Lab still offline", "+60 min: sends one reminder");

    // The boundary itself: due at exactly 57 minutes after the last send, not a second before.
    const b = harness();
    b.d1.sources = [src("src-1", T0)];
    await runAt(b, alertAt);
    const before = await runAt(b, alertAt + DEADMAN_REMINDER_MS - 1000);
    const at = await runAt(b, alertAt + DEADMAN_REMINDER_MS);
    check(DEADMAN_REMINDER_MS === 57 * MIN, "the reminder gap is 57 minutes");
    check(before.attempts.length === 0 && at.sent.length === 1, "56 min 59 s sends nothing; 57 min sends the reminder");
  });

  await scenario("AC3: reminders are timed from the actual send", async () => {
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    h.sendTakesMs = 60_000; // the minute-15 tick's send completes at minute 16
    await runAt(h, T0 + 15 * MIN);
    h.sendTakesMs = 0;
    check(
      deepEqual(state(h, "src-1"), { staleLastSeenAt: T0, lastSentAt: T0 + 16 * MIN }),
      `lastSentAt is the real send time, minute 16 ${JSON.stringify(state(h, "src-1"))}`,
    );
    const r70 = await runAt(h, T0 + 70 * MIN);
    check(r70.attempts.length === 0 && r70.writes.length === 0, "the minute-70 check sends nothing (54 min after the send)");
    const r75 = await runAt(h, T0 + 75 * MIN);
    check(r75.sent.length === 1 && r75.sent[0]?.title === "Lab still offline", "the minute-75 check sends one reminder");

    // A run 3 minutes late does not push the next reminder to the following tick.
    const late = harness();
    late.d1.sources = [src("src-1", T0)];
    await runAt(late, T0 + 18 * MIN); // the minute-15 tick, 3 minutes late
    const onTime = await runAt(late, T0 + 75 * MIN);
    check(onTime.sent.length === 1, "after a send 3 minutes late, the minute-75 check still sends the reminder");
  });

  await scenario("AC3: reminder sends the expected payload and updates state", async () => {
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    await runAt(h, T0 + 15 * MIN);
    const r = await runAt(h, T0 + 75 * MIN);
    const m = r.sent[0];
    check(r.attempts.length === 1 && m?.title === "Lab still offline", `title ${JSON.stringify(m?.title)}`);
    check(m?.priority === 5, `priority ${String(m?.priority)}`);
    const body = "Homelab was last seen 75 minutes ago, at 2026-12-22 01:30 Asia/Manila.";
    check(m?.message === body, `body ${JSON.stringify(m?.message)}`);
    check(
      deepEqual(r.writes, ["upsert src-1"]) &&
        deepEqual(state(h, "src-1"), { staleLastSeenAt: T0, lastSentAt: T0 + 75 * MIN }),
      `state updated to ${JSON.stringify(state(h, "src-1"))} (first stale heartbeat kept)`,
    );
  });

  await scenario("AC3: heartbeats stopping at t0, checks every 5 min to t0+180 send 1 alert and 2 reminders", async () => {
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    let quietWrites = 0;
    for (let t = T0; t <= T0 + 180 * MIN; t += 5 * MIN) {
      const r = await runAt(h, t);
      if (r.sent.length === 0) quietWrites += r.writes.length;
    }
    const got = h.attempts.map((m) => `${(m.at - T0) / MIN} ${String(m.title)}`);
    const want = ["15 Lab offline", "75 Lab still offline", "135 Lab still offline"];
    check(deepEqual(got, want), `messages ${JSON.stringify(got)}`);
    check(h.d1.writes.length === 3 && quietWrites === 0, `state written only on the 3 sends (${h.d1.writes.length})`);
  });

  // ── AC4 ────────────────────────────────────────────────────────────────────
  await scenario("AC4: recovery after an alert sends one back-online and clears the state", async () => {
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    await runAt(h, T0 + 15 * MIN);
    h.d1.sources = [src("src-1", T0 + 19 * MIN)];
    const r = await runAt(h, T0 + 20 * MIN);
    check(r.sent.length === 1 && r.sent[0]?.title === "Lab back online", "one back-online message");
    check(deepEqual(r.writes, ["delete src-1"]) && state(h, "src-1") === undefined, "state cleared");
    const after = await runAt(h, T0 + 25 * MIN);
    check(after.attempts.length === 0 && after.writes.length === 0, "the next run sends nothing, writes no state");

    // "Stale" (3 to 15 min) is not offline by labFreshness, so it is a recovery too.
    const s = harness();
    s.d1.sources = [src("src-2", T0)];
    await runAt(s, T0 + 15 * MIN);
    s.d1.sources = [src("src-2", T0 + 16 * MIN)];
    const stale = await runAt(s, T0 + 20 * MIN);
    check(stale.sent[0]?.title === "Lab back online", "a heartbeat 4 min old (stale band) counts as back online");
  });

  await scenario("AC4: recovery reports outage duration across reminders", async () => {
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    for (const at of [15, 75, 135]) {
      // A blip the checks never saw fresh: by +135 the heartbeat has moved to
      // t0+100 but is still offline. The outage still counts from t0.
      if (at === 135) h.d1.sources = [src("src-1", T0 + 100 * MIN)];
      await runAt(h, T0 + at * MIN);
      const st = state(h, "src-1") as { staleLastSeenAt?: number } | undefined;
      check(st?.staleLastSeenAt === T0, `after the +${at} min message the stored first stale heartbeat is still t0`);
    }
    h.d1.sources = [src("src-1", T0 + 150 * MIN + 30_000)];
    const r = await runAt(h, T0 + 155 * MIN);
    const m = r.sent[0];
    check(r.attempts.length === 1 && m?.title === "Lab back online", `title ${JSON.stringify(m?.title)}`);
    check(m?.priority === 3, `priority ${String(m?.priority)}`);
    check(m?.message === "Homelab is back online after 150 minutes offline.", `body ${JSON.stringify(m?.message)}`);
    check(deepEqual(r.writes, ["delete src-1"]), `state deleted ${JSON.stringify(r.writes)}`);
  });

  await scenario("AC4: a recovery with no alert sends nothing", async () => {
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    await runAt(h, T0 + 10 * MIN); // stale, not yet offline
    h.d1.sources = [src("src-1", T0 + 12 * MIN)];
    const r = await runAt(h, T0 + 15 * MIN);
    check(h.attempts.length === 0 && h.d1.writes.length === 0 && r.logs.length === 0, "no message, no state write, no log");
  });

  // ── AC5 ────────────────────────────────────────────────────────────────────
  await scenario("AC5: failed sends log safely and retry when still due", async () => {
    const kinds: { reply: Reply; reason: string }[] = [
      { reply: "throw", reason: "network error (TypeError)" },
      { reply: "500", reason: "HTTP 500" },
      { reply: "429", reason: "HTTP 429" },
      { reply: "302", reason: "redirect HTTP 302, not followed" },
      { reply: "307", reason: "redirect HTTP 307, not followed" },
      { reply: "hang", reason: "timed out after 10 s" },
    ];
    for (const k of kinds) {
      const h = harness();
      h.d1.sources = [src("src-1", T0)];
      h.replies = [k.reply];
      h.now = T0 + 15 * MIN;
      const pending = h.run();
      if (k.reply === "hang") {
        for (let i = 0; i < 100 && h.attempts.length === 0; i++) await tick();
        await tick();
        const timer = h.timers.find((t) => !t.cancelled);
        check(timer?.ms === 10_000, `${k.reply}: the request has a 10_000 ms timeout (${timer?.ms})`);
        timer?.fn();
        // Watchdog: if the abort never settles the request, fail after 3 s of
        // real time instead of hanging the suite, and move on so teardown runs.
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
          pending.then(() => "settled" as const),
          new Promise<"stuck">((resolve) => {
            watchdog = setTimeout(() => resolve("stuck"), 3000);
          }),
        ]);
        if (watchdog !== undefined) clearTimeout(watchdog);
        check(outcome === "settled", `${k.reply}: the aborted request settles (3 s watchdog)`);
        if (outcome === "stuck") continue;
      }
      await pending;
      const line = `error [deadman] "Lab offline" for source src-1 not sent (${k.reason}); retried next run if still due`;
      check(deepEqual(h.logs, [line]), `${k.reply}: one failure log ${JSON.stringify(h.logs)}`);
      check(noSecret(h.logs), `${k.reply}: the log has no topic`);
      check(h.attempts.length === 1 && h.attempts[0]?.redirect === "manual", `${k.reply}: one request, no follow-up`);
      check(h.d1.writes.length === 0 && h.d1.states.size === 0, `${k.reply}: no state change`);
      const next = await runAt(h, T0 + 20 * MIN);
      check(
        next.sent.length === 1 && next.sent[0]?.title === "Lab offline" && next.writes.length === 1,
        `${k.reply}: the next run sends the alert again and records it`,
      );
    }

    // A failed reminder and a failed recovery are retried the same way.
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    await runAt(h, T0 + 15 * MIN);
    h.replies = ["500"];
    const failedReminder = await runAt(h, T0 + 75 * MIN);
    check(failedReminder.sent.length === 0 && failedReminder.writes.length === 0, "failed reminder: no state change");
    const retriedReminder = await runAt(h, T0 + 80 * MIN);
    check(retriedReminder.sent[0]?.title === "Lab still offline", "failed reminder: retried on the next run");
    h.d1.sources = [src("src-1", T0 + 84 * MIN)];
    h.replies = ["429"];
    const failedRecovery = await runAt(h, T0 + 85 * MIN);
    check(failedRecovery.sent.length === 0 && failedRecovery.writes.length === 0, "failed recovery: no state change");
    h.d1.sources = [src("src-1", T0 + 89 * MIN)];
    const retriedRecovery = await runAt(h, T0 + 90 * MIN);
    check(
      retriedRecovery.sent[0]?.title === "Lab back online" &&
        retriedRecovery.sent[0].message === "Homelab is back online after 89 minutes offline.",
      `failed recovery: retried next run ${JSON.stringify(retriedRecovery.sent[0]?.message)}`,
    );
    check(noSecret(h.logs), "no log line carries the topic");
  });

  await scenario("AC5: recovery after a failed first alert sends no message", async () => {
    const h = harness();
    h.d1.sources = [src("src-1", T0)];
    h.replies = ["500"];
    await runAt(h, T0 + 15 * MIN);
    h.d1.sources = [src("src-1", T0 + 18 * MIN)];
    const r = await runAt(h, T0 + 20 * MIN);
    check(h.sent.length === 0 && r.attempts.length === 0, "neither an offline retry nor a recovery is sent");
    check(h.d1.writes.length === 0, "no state change across both runs");
  });

  await scenario("AC5: D1 read failure ends the run safely", async () => {
    const used: string[] = [];
    const failingDb = {
      prepare: (sql: string) => ({
        bind: (..._params: unknown[]) => ({
          all: async () => {
            used.push(`all ${sql.slice(0, 6)}`);
            throw new Error(`D1_ERROR: storage unavailable (${TOPIC} ${TOKEN})`);
          },
          run: async () => {
            used.push(`run ${sql.slice(0, 6)}`);
            throw new Error("unexpected write");
          },
          first: async () => {
            used.push(`first ${sql.slice(0, 6)}`);
            throw new Error("unexpected first");
          },
        }),
      }),
      batch: async () => {
        used.push("batch");
        throw new Error("unexpected batch");
      },
    };
    const promises: Promise<unknown>[] = [];
    let threw = false;
    const run = await inWorker(async () => {
      await bundle.default.scheduled(
        { cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry() {} },
        { DB: failingDb, CACHE: kvSpy(used), DEADMAN_NTFY_TOPIC: TOPIC, DEADMAN_NTFY_TOKEN: TOKEN },
        workerCtx(promises),
      );
      return Promise.allSettled(promises);
    }).catch(() => {
      threw = true;
      return null;
    });
    check(!threw && promises.length === 1, "the built Worker's scheduled() completes with one waitUntil job");
    check(run?.value.every((s) => s.status === "fulfilled") === true, "its waitUntil work settles fulfilled (nothing escapes)");
    check(
      deepEqual(run?.lines, ["[deadman] source read failed (Error); no alerts this run"]) && noSecret(run?.lines ?? []),
      `one log line without the topic ${JSON.stringify(run?.lines)}`,
    );
    check(run?.requests.length === 0, "no send");
    check(deepEqual(used, ["all SELECT"]), `only the one failed read, no state change and no KV ${JSON.stringify(used)}`);
  });

  await scenario("AC5: state failures are isolated per source", async () => {
    const h = harness();
    const badJson = "{not json";
    const badShape = JSON.stringify({ staleLastSeenAt: "yesterday", lastSentAt: T0 });
    h.d1.states.set("src-a", badJson);
    h.d1.states.set("src-b", badShape);
    h.d1.states.set("src-d", JSON.stringify({ staleLastSeenAt: T0 - 30 * MIN, lastSentAt: T0 - 10 * MIN }));
    h.d1.failUpsert.add("src-c");
    h.d1.failDelete.add("src-d");
    h.d1.sources = [
      src("src-a", T0 - 60 * MIN, "Alpha"),
      src("src-b", T0 - 60 * MIN, "Bravo"),
      src("src-c", T0 - 60 * MIN, "Charlie"),
      src("src-d", T0 - 1 * MIN, "Delta"),
      src("src-e", T0 - 60 * MIN, "Echo"),
    ];
    const r = await runAt(h, T0);
    const errors = r.logs.filter((l) => l.startsWith("error "));
    check(
      deepEqual(errors, [
        "error [deadman] alert state for source src-a can't be decoded; skipped this run, row left as is",
        "error [deadman] alert state for source src-b can't be decoded; skipped this run, row left as is",
        "error [deadman] state write failed for source src-c (Error); a later run may repeat the message",
        "error [deadman] state delete failed for source src-d (Error); a later run may repeat the message",
      ]),
      `four failure lines ${JSON.stringify(errors)}`,
    );
    check(noSecret(r.logs), "no log line carries the topic");
    check(
      deepEqual(
        r.attempts.map((m) => `${String(m.title)}: ${m.message.split(" ")[0]}`),
        ["Lab offline: Charlie", "Lab back online: Delta", "Lab offline: Echo"],
      ),
      `src-a and src-b skipped; src-c, src-d and src-e still checked ${JSON.stringify(r.attempts.map((m) => m.title))}`,
    );
    check(h.d1.states.get("src-a") === badJson && h.d1.states.get("src-b") === badShape, "undecodable rows left unchanged");
    check(!r.writes.some((w) => w.endsWith("src-a") || w.endsWith("src-b")), "no write for the skipped sources");
    check(h.d1.states.has("src-e") && !h.d1.states.has("src-c"), "src-e recorded; src-c has no state");
    check(h.d1.states.has("src-d"), "src-d state remains after the failed delete");
    h.d1.failUpsert.clear();
    const again = await runAt(h, T0 + 5 * MIN);
    check(
      again.sent.some((m) => m.message.startsWith("Charlie")),
      "after a failed write a later run may repeat the alert (it does, for src-c)",
    );
  });

  // ── AC6 ────────────────────────────────────────────────────────────────────
  await scenario("AC6: unset and empty topics each log once and skip sending", async () => {
    for (const topic of [undefined, "", "   "]) {
      const h = harness(topic, TOKEN);
      h.d1.sources = [src("src-1", T0 - 60 * MIN)];
      let threw = false;
      for (const at of [T0, T0 + 5 * MIN]) {
        const r = await runAt(h, at).catch(() => {
          threw = true;
          return null;
        });
        check(
          deepEqual(r?.logs, ["error [deadman] DEADMAN_NTFY_TOPIC is not set; no alerts sent"]),
          `topic ${JSON.stringify(topic)}: one log line this run`,
        );
      }
      check(!threw, `topic ${JSON.stringify(topic)}: no throw`);
      check(
        h.attempts.length === 0 && h.d1.reads.length === 0 && h.d1.writes.length === 0,
        `topic ${JSON.stringify(topic)}: nothing read, written or sent`,
      );
    }
  });

  // ── AC7 (local D1: the shipped SQL decides eligibility) ────────────────────
  const realNow = Date.now() + 60 * MIN; // the seeded demo lab (last seen ~now) is offline by then

  await scenario("AC7: null heartbeats and the demo user never alert; two users' sources each alert on their own", async () => {
    await clearSources(db);
    await addUser(db, "user-a", OWNER_TZ);
    await addUser(db, "user-b", null);
    const stale = realNow - 90 * MIN;
    await addSource(db, "a-1", "user-a", "Alpha lab", stale);
    await addSource(db, "b-1", "user-b", "Beta lab", stale);
    await addSource(db, "b-2", "user-b", "Beta spare", null);
    await addSource(db, "demolab9-0000-7000-8000-000000000000", DEMO_USER_ID, "Demo stale", stale);
    const demo = await db.prepare("SELECT COUNT(*) AS n FROM lab_sources WHERE user_id = ?").bind(DEMO_USER_ID).first<{ n: number }>();
    check((demo?.n ?? 0) >= 2, `the demo user has seeded and stale sources (${demo?.n})`);

    const { h } = realHarness(db, realNow);
    await h.run();
    const bodies = h.sent.map((m) => m.message);
    check(h.sent.length === 2, `exactly two alerts (${h.sent.length})`);
    check(
      /^Alpha lab was last seen 90 minutes ago, at \d{4}-\d\d-\d\d \d\d:\d\d Asia\/Manila\.$/.test(bodies[0] ?? ""),
      `user A's source alerts in A's timezone: ${JSON.stringify(bodies[0])}`,
    );
    check(
      /^Beta lab was last seen 90 minutes ago, at \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/.test(bodies[1] ?? ""),
      `user B's source alerts in UTC (no settings row): ${JSON.stringify(bodies[1])}`,
    );
    const rows = await stateRows(db);
    check(deepEqual(rows.map((r) => r.source_id), ["a-1", "b-1"]), "a state row per alerted source, for a-1 and b-1 only");
    check(
      deepEqual(JSON.parse(rows[0]?.state ?? "null"), { staleLastSeenAt: stale, lastSentAt: realNow }),
      `the state row holds the stale heartbeat and send time ${rows[0]?.state}`,
    );
    check(!bodies.some((b) => b.startsWith("Demo") || b.startsWith("Beta spare")), "no demo or null-heartbeat alert");

    // The next run reads that state back in the same query: nothing is due.
    const second = realHarness(db, realNow + 5 * MIN);
    await second.h.run();
    check(
      second.h.attempts.length === 0 && second.calls.length === 1 && second.calls[0]?.kind === "all",
      "the next run reads the state back and sends and writes nothing",
    );
  });

  await scenario("AC7: evaluates up to 10 eligible sources and reports overflow", async () => {
    await clearSources(db);
    const stale = realNow - 90 * MIN;
    // Ineligible rows whose ids sort FIRST: a LIMIT applied before the filter would let them crowd out real ones.
    for (let i = 1; i <= 5; i++) {
      await addSource(db, `aaa-null-${i}`, "user-a", `aaa-null-${i}`, null);
      await addSource(db, `aab-demo-${i}`, DEMO_USER_ID, `aab-demo-${i}`, stale);
    }
    const ids = Array.from({ length: 10 }, (_, i) => `src-${String(i + 1).padStart(2, "0")}`);
    const shuffled = ids.map((id, i) => ({ id, k: (i * 7) % 11 })).sort((x, y) => x.k - y.k).map((x) => x.id);
    check(!deepEqual(shuffled, ids), `eligible sources are inserted out of id order ${JSON.stringify(shuffled)}`);
    for (const [i, id] of shuffled.entries()) await addSource(db, id, i % 2 === 0 ? "user-a" : "user-b", id, stale);

    const at10 = realHarness(db, realNow);
    await at10.h.run();
    const labels10 = at10.h.attempts.map((m) => m.message.split(" ")[0]);
    check(deepEqual(labels10, ids), `10 eligible: all 10 checked in id order (${labels10.length})`);
    check(!at10.h.logs.some((l) => l.includes("more than")), "10 eligible: no overflow log");
    check(at10.h.attempts.length <= 10, `10 newly offline: at most 10 outgoing requests in the run (${at10.h.attempts.length})`);
    notes.push(`rows_read of the source query, 10 eligible + 10 ineligible + seeded demo rows: ${at10.calls[0]?.rowsRead}`);

    await db.prepare("DELETE FROM lab_alert_states").run();
    await addSource(db, "src-05b", "user-b", "src-05b", stale);
    const at11 = realHarness(db, realNow);
    await at11.h.run();
    const want = [...ids, "src-05b"].sort().slice(0, 10);
    const labels11 = at11.h.attempts.map((m) => m.message.split(" ")[0]);
    check(deepEqual(labels11, want), `11 eligible: the first 10 by id are checked, src-10 is not ${JSON.stringify(labels11)}`);
    check(at11.h.attempts.length === 10, `11 eligible: 10 outgoing requests (${at11.h.attempts.length})`);
    const overflow = at11.h.logs.filter((l) => l.includes("more than"));
    check(
      deepEqual(overflow, ["error [deadman] more than 10 eligible lab sources; checked the first 10"]),
      `11 eligible: exactly one overflow log ${JSON.stringify(overflow)}`,
    );
    notes.push(`rows_read of the source query, 11 eligible + 10 ineligible + seeded demo rows: ${at11.calls[0]?.rowsRead}`);
    await clearSources(db);
    await db.prepare("DELETE FROM lab_sources WHERE id LIKE 'aab-demo-%'").run();
  });

  // ── AC8 ────────────────────────────────────────────────────────────────────
  await scenario("AC8: dead-man check uses one bounded read and keeps the topic private", async () => {
    // Shape of the one read (fake D1).
    const h = harness(TOPIC, TOKEN);
    h.d1.sources = [src("src-1", T0), src("src-2", T0 - 120 * MIN), src("src-3", T0 + 14 * MIN)];
    h.d1.states.set("src-3", JSON.stringify({ staleLastSeenAt: T0 - 20 * MIN, lastSentAt: T0 }));
    await runAt(h, T0 + 15 * MIN);
    const sql = h.d1.reads[0]?.sql ?? "";
    check(h.d1.reads.length === 1 && h.attempts.length === 3, `one D1 read for a run with three sends (${h.d1.reads.length})`);
    check(/^SELECT\b/i.test(sql) && !/\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|DROP|ALTER)\b/i.test(sql), "the read is a SELECT");
    check(
      /\bLEFT JOIN user_settings AS us ON us\.user_id = s\.user_id\b/.test(sql) && /\bus\.timezone\b/.test(sql),
      "joined to user_settings.timezone",
    );
    check(/\bLEFT JOIN lab_alert_states AS a ON a\.source_id = s\.id\b/.test(sql) && /\ba\.state\b/.test(sql), "joined to the state table");
    const where = sql.indexOf("WHERE");
    const order = sql.indexOf("ORDER BY s.id");
    const limit = sql.search(/LIMIT 11$/);
    check(
      where > 0 && order > where && limit > order &&
        sql.slice(where, order).includes("s.last_seen_at IS NOT NULL") &&
        sql.slice(where, order).includes("s.user_id <> ?"),
      "excludes null heartbeats and the demo user, then orders by source id, then LIMIT 11",
    );
    check(deepEqual(h.d1.reads[0]?.params, [DEMO_USER_ID]) && DEMO_USER_ID === "demo0000-0000-7000-8000-000000000000", "binds the demo user id");
    check(h.d1.writes.length === 3, "D1 writes only for the three sends");
    const quiet = await runAt(h, T0 + 20 * MIN);
    check(quiet.attempts.length === 0 && quiet.writes.length === 0, "a run that sends nothing makes no D1 write");

    // Every publish: a JSON POST to exactly https://ntfy.sh/, topic only in the body, bearer only with a token.
    const noToken = harness();
    noToken.d1.sources = [src("src-1", T0)];
    await runAt(noToken, T0 + 15 * MIN);
    for (const [name, requests, token] of [
      ["with token", h.attempts, TOKEN],
      ["without token", noToken.attempts, undefined],
    ] as const) {
      check(
        requests.length > 0 &&
          requests.every(
            (r) =>
              r.url === "https://ntfy.sh/" &&
              r.method === "POST" &&
              r.redirect === "manual" &&
              r.headers["Content-Type"] === "application/json" &&
              r.topic === TOPIC &&
              !r.url.includes(TOPIC) &&
              !Object.values(r.headers).some((v) => v.includes(TOPIC)),
          ),
        `${name}: every publish is a JSON POST to exactly https://ntfy.sh/ with the topic only in the body`,
      );
      check(
        requests.every((r) =>
          token === undefined ? !("Authorization" in r.headers) : r.headers.Authorization === `Bearer ${token}`,
        ),
        `${name}: ${token === undefined ? "no Authorization header" : "Authorization: Bearer <token>"}`,
      );
      check(
        requests.every((r) => deepEqual(Object.keys(JSON.parse(r.rawBody) as object).sort(), ["message", "priority", "title", "topic"])),
        `${name}: the body is {topic, title, message, priority}`,
      );
    }
    const blank = harness(TOPIC, "  ");
    blank.d1.sources = [src("src-1", T0)];
    await runAt(blank, T0 + 15 * MIN);
    check(blank.attempts.length === 1 && !("Authorization" in (blank.attempts[0]?.headers ?? {})), "an empty token sends no Authorization header");

    // The scrubber backstop: a line that would carry either secret (here through
    // a source id, the only free text a log line includes) is redacted.
    const scrub = harness(TOPIC, TOKEN);
    scrub.d1.sources = [src(`id-${TOPIC}-${TOKEN}`, T0)];
    scrub.d1.states.set(`id-${TOPIC}-${TOKEN}`, "{bad");
    await runAt(scrub, T0 + 15 * MIN);
    check(
      deepEqual(scrub.logs, ["error [deadman] alert state for source id-[redacted]-[redacted] can't be decoded; skipped this run, row left as is"]),
      `both secrets are scrubbed from log lines ${JSON.stringify(scrub.logs)}`,
    );

    // The same read on the real schema writes nothing, and the upsert/delete work.
    await addUser(db, "user-c", null);
    await addSource(db, "c-1", "user-c", "Charlie lab", realNow - 90 * MIN);
    const real = realHarness(db, realNow);
    await real.h.run();
    const reads = real.calls.filter((c) => c.kind === "all");
    check(
      reads.length === 1 && reads[0]?.sql === DEADMAN_SOURCES_SQL && reads[0].rowsWritten === 0,
      `local D1: one read, 0 rows written (rows_read ${reads[0]?.rowsRead})`,
    );
    check(
      deepEqual(real.calls.filter((c) => c.kind === "run").map((c) => c.sql), [DEADMAN_UPSERT_SQL]) && real.h.sent.length === 1,
      "local D1: one send, one upsert",
    );
    const fresh = realHarness(db, realNow + 5 * MIN);
    await db.prepare("UPDATE lab_sources SET last_seen_at = ? WHERE id = 'c-1'").bind(realNow + 4 * MIN).run();
    await fresh.h.run();
    check(
      fresh.h.sent[0]?.title === "Lab back online" &&
        deepEqual(fresh.calls.filter((c) => c.kind === "run").map((c) => c.sql), [DEADMAN_DELETE_SQL]) &&
        (await stateRows(db)).length === 0,
      "local D1: the recovery deletes the state row",
    );

    // GET /api/lab from the built Worker, with both secrets set.
    const email = "deadman-check@example.test";
    const workerEnv = { ...env, DB: db, DEV_AUTH_EMAIL: email, DEADMAN_NTFY_TOPIC: TOPIC, DEADMAN_NTFY_TOKEN: TOKEN };
    const get = (path: string) =>
      inWorker(async () => {
        const res = await bundle.default.fetch(new Request(`https://centralcommand.studiosc.dev${path}`), workerEnv, workerCtx([]));
        return { status: res.status, headers: [...res.headers].join("\n"), text: await res.text() };
      });
    await get("/api/lab"); // creates the dev user
    const user = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: string }>();
    check(typeof user?.id === "string", "the dev user exists");
    await addSource(db, "dev-1", user?.id ?? "", "Dev lab", realNow - 90 * MIN);
    const alerted = realHarness(db, realNow).h;
    await alerted.run();
    check(alerted.sent.some((m) => m.message.startsWith("Dev lab")), "the dev user's source has an alert outstanding");
    const lab = await get("/api/lab");
    check(lab.value.status === 200 && lab.value.text.includes("Dev lab"), `GET /api/lab answers 200 with the source (${lab.value.status})`);
    check(
      [TOPIC, TOKEN].every((secret) => !lab.value.text.includes(secret) && !lab.value.headers.includes(secret)),
      "GET /api/lab: neither secret is in the response body or headers",
    );

    // Every log line captured across every scenario, the built Worker's included.
    check(allLogs.length > 0 && noSecret(allLogs), `neither secret is in any of ${allLogs.length} captured log lines`);

    const pkg = JSON.parse(await fs.readFile(new URL("package.json", apiDir), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    check(
      deepEqual(Object.keys(pkg.dependencies ?? {}).sort(), BASELINE_DEPENDENCIES) &&
        deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), BASELINE_DEV_DEPENDENCIES),
      "apps/api/package.json gains no dependency",
    );
    const module = await fs.readFile(new URL("src/workers/deadman-cron.ts", apiDir), "utf8");
    check(!/\bCACHE\b|KVNamespace/.test(module.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), "the check module has no KV binding in its code");
  });

  // ── AC9 ────────────────────────────────────────────────────────────────────
  await scenario("AC9: revoking a source still works and clears its alert state", async () => {
    await clearSources(db);
    await addSource(db, "rev-1", "user-a", "Revoked lab", realNow - 90 * MIN);
    const { h } = realHarness(db, realNow);
    await h.run();
    check((await stateRows(db)).length === 1, "an alert state row exists");
    // The statements services/lab.ts deleteLabSource runs: snapshot, then source.
    await db.prepare("DELETE FROM lab_snapshots WHERE source_id = ?").bind("rev-1").run();
    await db.prepare("DELETE FROM lab_sources WHERE id = ?").bind("rev-1").run();
    check((await stateRows(db)).length === 0, "the source delete succeeds and cascades to its state row");
  });
}

await main();
