/**
 * Deterministic check of the homelab dead-man alert (STU-88,
 * src/workers/deadman-cron.ts): one named scenario per acceptance criterion.
 *
 * It drives the shipped module — not a copy — with fakes for D1, KV, fetch and
 * the clock. The SQL-level criteria (which sources are eligible, id order, the
 * 101-row bound, no writes) also run against a LOCAL in-memory D1 built from
 * packages/db/migrations and seed-demo.sql through `getPlatformProxy`
 * (`persist: false`, `remoteBindings: false`: nothing touches Cloudflare). The
 * cron wiring and the `GET /api/lab` privacy check load the built Worker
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
  DEADMAN_REMINDER_MS,
  DEADMAN_SEND_TIMEOUT_MS,
  DEADMAN_SOURCES_SQL,
  DEADMAN_STATE_PREFIX,
  checkDeadman,
  dispatchCron,
  type CronJob,
  type DeadmanD1,
  type DeadmanDeps,
  type DeadmanFetch,
  type DeadmanKV,
} from "../src/workers/deadman-cron.ts";

// No @types/node in this repo (and no new dependency for a dev script): declare
// the globals used and type the one Node module loaded.
declare const process: { exitCode: number | undefined };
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
/** Every log line any scenario captured, for the topic-privacy assertion. */
const allLogs: string[] = [];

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

// ─── Fakes ───────────────────────────────────────────────────────────────────

interface Row {
  id: string;
  label: string;
  last_seen_at: number | null;
  timezone: string | null;
}

function row(id: string, lastSeenAt: number | null, label = "Homelab", timezone: string | null = OWNER_TZ): Row {
  return { id, label, last_seen_at: lastSeenAt, timezone };
}

class FakeD1 implements DeadmanD1 {
  rows: unknown[] = [];
  fail = false;
  calls: { sql: string; params: unknown[] }[] = [];
  prepare(sql: string) {
    return {
      bind: (...params: unknown[]) => ({
        all: async (): Promise<{ results: unknown[] }> => {
          this.calls.push({ sql, params });
          if (this.fail) throw new Error(`D1_ERROR: network lost (https://ntfy.sh/${TOPIC})`);
          return { results: this.rows };
        },
      }),
    };
  }
}

class FakeKV implements DeadmanKV {
  store = new Map<string, string>();
  ops: string[] = [];
  failGet = new Set<string>();
  failPut = new Set<string>();
  failDelete = new Set<string>();
  private readonly events: string[];
  constructor(events: string[]) {
    this.events = events;
  }
  async get(key: string): Promise<string | null> {
    this.ops.push(`get ${key}`);
    if (this.failGet.has(key)) throw new Error(`KV GET failed for ${key} (topic ${TOPIC})`);
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.ops.push(`put ${key}`);
    this.events.push(`put ${key}`);
    if (this.failPut.has(key)) throw new Error(`KV PUT failed for ${key} (topic ${TOPIC})`);
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.ops.push(`delete ${key}`);
    this.events.push(`delete ${key}`);
    if (this.failDelete.has(key)) throw new Error(`KV DELETE failed for ${key} (topic ${TOPIC})`);
    this.store.delete(key);
  }
  writes(): string[] {
    return this.ops.filter((op) => !op.startsWith("get "));
  }
}

type Reply = "ok" | "500" | "throw" | "hang";

interface Sent {
  url: string;
  method: string;
  title: string;
  priority: string;
  body: string;
  at: number;
}

interface Timer {
  ms: number;
  fn: () => void;
  cancelled: boolean;
  fired: boolean;
}

interface Harness {
  deps: DeadmanDeps;
  d1: FakeD1;
  kv: FakeKV;
  /** Requests answered 2xx. */
  sent: Sent[];
  /** Every request made, whatever the reply. */
  attempts: Sent[];
  /** Replies for the next requests, in order; "ok" once empty. */
  replies: Reply[];
  logs: string[];
  timers: Timer[];
  events: string[];
  now: number;
  run(): Promise<void>;
}

/** `harness()` uses the test topic; `harness(undefined)` is an unset secret. */
function harness(...args: [topic?: string | undefined]): Harness {
  const topic = args.length === 0 ? TOPIC : args[0];
  const events: string[] = [];
  const h: Harness = {
    deps: undefined as unknown as DeadmanDeps,
    d1: new FakeD1(),
    kv: new FakeKV(events),
    sent: [],
    attempts: [],
    replies: [],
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
    const request: Sent = {
      url,
      method: init.method,
      title: init.headers.Title ?? "",
      priority: init.headers.Priority ?? "",
      body: init.body,
      at: h.now,
    };
    h.attempts.push(request);
    events.push(`fetch ${request.title}`);
    const reply = h.replies.shift() ?? "ok";
    if (reply === "throw") return Promise.reject(new TypeError(`fetch failed: ${url}`));
    if (reply === "500") return Promise.resolve({ ok: false, status: 500 });
    if (reply === "hang") {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () =>
          reject(new DOMException(`The operation was aborted: ${url}`, "AbortError")),
        );
      });
    }
    h.sent.push(request);
    return Promise.resolve({ ok: true, status: 200 });
  };
  h.deps = {
    db: h.d1,
    kv: h.kv,
    fetch: fakeFetch,
    now: () => h.now,
    schedule: (fn, ms) => {
      const timer: Timer = { ms, fn, cancelled: false, fired: false };
      h.timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    topic,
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
  const writes = h.kv.writes().length;
  const logs = h.logs.length;
  await h.run();
  return {
    sent: h.sent.slice(sent),
    attempts: h.attempts.slice(attempts),
    writes: h.kv.writes().slice(writes),
    logs: h.logs.slice(logs),
  };
}

function state(h: Harness, id: string): unknown {
  const raw = h.kv.store.get(DEADMAN_STATE_PREFIX + id);
  return raw === undefined ? undefined : JSON.parse(raw);
}

const noTopic = (lines: readonly string[]): boolean => lines.every((l) => !l.includes(TOPIC));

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

/** A harness whose D1 is the real local database, with every call recorded. */
function realHarness(db: D1Database, now: number) {
  const h = harness();
  h.now = now;
  const calls: { sql: string; params: unknown[]; changes: number; rowsWritten: number }[] = [];
  h.deps.db = {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => ({
        all: async () => {
          const result = await db.prepare(sql).bind(...params).all();
          calls.push({ sql, params, changes: result.meta.changes, rowsWritten: result.meta.rows_written });
          return result;
        },
      }),
    }),
  };
  return { h, calls };
}

/** Swap console and the global fetch while the built Worker runs. */
async function inWorker<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[]; requests: string[] }> {
  const lines: string[] = [];
  const requests: string[] = [];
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
    requests.push(url);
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

// ─── Scenarios ───────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Setting up a local in-memory D1 (migrations + seed-demo.sql) and the built Worker…");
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

    // The real handler, from the built Worker.
    await db.prepare("DELETE FROM lab_sources WHERE user_id <> ?").bind(DEMO_USER_ID).run();
    await addUser(db, "user-cron", OWNER_TZ);
    const now = Date.now();
    await addSource(db, "cron-src", "user-cron", "Cron lab", now - 30 * MIN);
    const kv = new FakeKV([]);
    const workerEnv = { DB: db, CACHE: kv, APP_ORIGIN: env.APP_ORIGIN, DEADMAN_NTFY_TOPIC: TOPIC };

    const deadman: Promise<unknown>[] = [];
    const run5 = await inWorker(async () => {
      await bundle.default.scheduled({ cron: "*/5 * * * *", scheduledTime: now, noRetry() {} }, workerEnv, workerCtx(deadman));
      await Promise.all(deadman);
    });
    check(deadman.length === 1, `built Worker: "*/5 * * * *" starts 1 job (started ${deadman.length})`);
    check(
      deepEqual(run5.requests, [`https://ntfy.sh/${TOPIC}`]),
      `built Worker: "*/5 * * * *" sends one ntfy.sh message (${run5.requests.length} request(s))`,
    );
    check(kv.store.has(`${DEADMAN_STATE_PREFIX}cron-src`), "built Worker: the alert state was recorded");

    const daily: Promise<unknown>[] = [];
    const run8 = await inWorker(async () => {
      await bundle.default.scheduled({ cron: "0 8 * * *", scheduledTime: now, noRetry() {} }, workerEnv, workerCtx(daily));
      await Promise.allSettled(daily);
    });
    check(daily.length === DAILY.length, `built Worker: "0 8 * * *" starts ${DAILY.length} jobs (started ${daily.length})`);
    check(
      !run8.requests.some((u) => u.startsWith("https://ntfy.sh/")),
      "built Worker: a daily cron sends no dead-man message",
    );
    await db.prepare("DELETE FROM lab_sources WHERE id = 'cron-src'").run();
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
        { DB: db, CACHE: new FakeKV([]), DEADMAN_NTFY_TOPIC: TOPIC },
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
      h.d1.rows = [row("src-1", T0, "Homelab", c.timezone)];
      const early = await runAt(h, T0 + LAB_OFFLINE_AFTER_MS - 1000);
      check(early.attempts.length === 0 && early.writes.length === 0, `${c.label}: 14 min 59 s sends nothing, writes no KV`);

      const due = await runAt(h, T0 + LAB_OFFLINE_AFTER_MS);
      const m = due.sent[0];
      check(due.attempts.length === 1, `${c.label}: 15 min sends exactly one message`);
      check(m?.url === `https://ntfy.sh/${TOPIC}` && m.method === "POST", `${c.label}: POST to https://ntfy.sh/<topic>`);
      check(m?.title === "Lab offline" && m.priority === "5", `${c.label}: title "Lab offline", priority 5`);
      const body = `Homelab was last seen 15 minutes ago, at ${c.time}.`;
      check(m?.body === body, `${c.label}: body ${JSON.stringify(m?.body)} === ${JSON.stringify(body)}`);
      check(
        deepEqual(due.writes, [`put ${DEADMAN_STATE_PREFIX}src-1`]) &&
          deepEqual(state(h, "src-1"), { staleLastSeenAt: T0, lastSentAt: T0 + LAB_OFFLINE_AFTER_MS }),
        `${c.label}: KV records the alert ${JSON.stringify(state(h, "src-1"))}`,
      );
      check(
        h.events.indexOf("fetch Lab offline") < h.events.indexOf(`put ${DEADMAN_STATE_PREFIX}src-1`),
        `${c.label}: state is written after the send succeeded`,
      );
      check(h.timers.length === 1 && h.timers.every((t) => t.cancelled), `${c.label}: the 10 s send timer was cleared`);
    }
  });

  // ── AC3 ────────────────────────────────────────────────────────────────────
  await scenario("AC3: reminders wait 60 minutes and runs in between write no KV", async () => {
    const h = harness();
    h.d1.rows = [row("src-1", T0)];
    const alertAt = T0 + 15 * MIN;
    await runAt(h, alertAt);
    for (const offset of [5, 55]) {
      const r = await runAt(h, alertAt + offset * MIN);
      check(r.attempts.length === 0 && r.writes.length === 0, `+${offset} min: sends nothing, writes no KV`);
    }
    const r60 = await runAt(h, alertAt + DEADMAN_REMINDER_MS);
    check(r60.sent.length === 1 && r60.sent[0]?.title === "Lab still offline", "+60 min: sends one reminder");
  });

  await scenario("AC3: reminder sends the expected payload and updates state", async () => {
    const h = harness();
    h.d1.rows = [row("src-1", T0)];
    await runAt(h, T0 + 15 * MIN);
    const r = await runAt(h, T0 + 75 * MIN);
    const m = r.sent[0];
    check(r.attempts.length === 1 && m?.title === "Lab still offline", `title ${JSON.stringify(m?.title)}`);
    check(m?.priority === "5", `priority ${m?.priority}`);
    const body = "Homelab was last seen 75 minutes ago, at 2026-12-22 01:30 Asia/Manila.";
    check(m?.body === body, `body ${JSON.stringify(m?.body)}`);
    check(
      deepEqual(r.writes, [`put ${DEADMAN_STATE_PREFIX}src-1`]) &&
        deepEqual(state(h, "src-1"), { staleLastSeenAt: T0, lastSentAt: T0 + 75 * MIN }),
      `KV updated to ${JSON.stringify(state(h, "src-1"))} (first stale heartbeat kept)`,
    );
  });

  await scenario("AC3: heartbeats stopping at t0, checks every 5 min to t0+180 send 1 alert and 2 reminders", async () => {
    const h = harness();
    h.d1.rows = [row("src-1", T0)];
    let quietWrites = 0;
    for (let t = T0; t <= T0 + 180 * MIN; t += 5 * MIN) {
      const r = await runAt(h, t);
      if (r.sent.length === 0) quietWrites += r.writes.length;
    }
    const got = h.attempts.map((m) => `${(m.at - T0) / MIN} ${m.title}`);
    const want = ["15 Lab offline", "75 Lab still offline", "135 Lab still offline"];
    check(deepEqual(got, want), `messages ${JSON.stringify(got)}`);
    check(h.kv.writes().length === 3 && quietWrites === 0, `KV written only on the 3 sends (${h.kv.writes().length})`);
  });

  // ── AC4 ────────────────────────────────────────────────────────────────────
  await scenario("AC4: recovery after an alert sends one back-online and clears the state", async () => {
    const h = harness();
    h.d1.rows = [row("src-1", T0)];
    await runAt(h, T0 + 15 * MIN);
    h.d1.rows = [row("src-1", T0 + 19 * MIN)];
    const r = await runAt(h, T0 + 20 * MIN);
    check(r.sent.length === 1 && r.sent[0]?.title === "Lab back online", "one back-online message");
    check(deepEqual(r.writes, [`delete ${DEADMAN_STATE_PREFIX}src-1`]) && state(h, "src-1") === undefined, "state cleared");
    const after = await runAt(h, T0 + 25 * MIN);
    check(after.attempts.length === 0 && after.writes.length === 0, "the next run sends nothing, writes no KV");

    // "Stale" (3 to 15 min) is not offline by labFreshness, so it is a recovery too.
    const s = harness();
    s.d1.rows = [row("src-2", T0)];
    await runAt(s, T0 + 15 * MIN);
    s.d1.rows = [row("src-2", T0 + 16 * MIN)];
    const stale = await runAt(s, T0 + 20 * MIN);
    check(stale.sent[0]?.title === "Lab back online", "a heartbeat 4 min old (stale band) counts as back online");
  });

  await scenario("AC4: recovery reports outage duration across reminders", async () => {
    const h = harness();
    h.d1.rows = [row("src-1", T0)];
    for (const at of [15, 75, 135]) {
      // A blip the checks never saw fresh: by +135 the heartbeat has moved to
      // t0+100 but is still offline. The outage still counts from t0.
      if (at === 135) h.d1.rows = [row("src-1", T0 + 100 * MIN)];
      await runAt(h, T0 + at * MIN);
      const st = state(h, "src-1") as { staleLastSeenAt?: number } | undefined;
      check(st?.staleLastSeenAt === T0, `after the +${at} min message the stored first stale heartbeat is still t0`);
    }
    h.d1.rows = [row("src-1", T0 + 150 * MIN + 30_000)];
    const r = await runAt(h, T0 + 155 * MIN);
    const m = r.sent[0];
    check(r.attempts.length === 1 && m?.title === "Lab back online", `title ${JSON.stringify(m?.title)}`);
    check(m?.priority === "3", `priority ${m?.priority}`);
    check(m?.body === "Homelab is back online after 150 minutes offline.", `body ${JSON.stringify(m?.body)}`);
    check(deepEqual(r.writes, [`delete ${DEADMAN_STATE_PREFIX}src-1`]), `state deleted ${JSON.stringify(r.writes)}`);
  });

  await scenario("AC4: a recovery with no alert sends nothing", async () => {
    const h = harness();
    h.d1.rows = [row("src-1", T0)];
    await runAt(h, T0 + 10 * MIN); // stale, not yet offline
    h.d1.rows = [row("src-1", T0 + 12 * MIN)];
    const r = await runAt(h, T0 + 15 * MIN);
    check(h.attempts.length === 0 && h.kv.writes().length === 0 && r.logs.length === 0, "no message, no KV write, no log");
  });

  // ── AC5 ────────────────────────────────────────────────────────────────────
  await scenario("AC5: failed sends log safely and retry when still due", async () => {
    const kinds: { reply: Reply; reason: string }[] = [
      { reply: "throw", reason: "network error (TypeError)" },
      { reply: "500", reason: "HTTP 500" },
      { reply: "hang", reason: "timed out after 10 s" },
    ];
    for (const k of kinds) {
      const h = harness();
      h.d1.rows = [row("src-1", T0)];
      h.replies = [k.reply];
      h.now = T0 + 15 * MIN;
      const pending = h.run();
      if (k.reply === "hang") {
        for (let i = 0; i < 100 && h.attempts.length === 0; i++) await tick();
        await tick();
        const timer = h.timers.find((t) => !t.cancelled);
        check(timer?.ms === DEADMAN_SEND_TIMEOUT_MS, `${k.reply}: the request has a ${DEADMAN_SEND_TIMEOUT_MS} ms timeout`);
        timer?.fn();
      }
      await pending;
      const line = `error [deadman] "Lab offline" for source src-1 not sent (${k.reason}); retried next run if still due`;
      check(deepEqual(h.logs, [line]), `${k.reply}: one failure log ${JSON.stringify(h.logs)}`);
      check(noTopic(h.logs), `${k.reply}: the log has no topic`);
      check(h.kv.writes().length === 0 && h.kv.store.size === 0, `${k.reply}: no KV change`);
      const next = await runAt(h, T0 + 20 * MIN);
      check(
        next.sent.length === 1 && next.sent[0]?.title === "Lab offline" && next.writes.length === 1,
        `${k.reply}: the next run sends the alert again and records it`,
      );
    }

    // A failed reminder and a failed recovery are retried the same way.
    const h = harness();
    h.d1.rows = [row("src-1", T0)];
    await runAt(h, T0 + 15 * MIN);
    h.replies = ["500"];
    const failedReminder = await runAt(h, T0 + 75 * MIN);
    check(failedReminder.sent.length === 0 && failedReminder.writes.length === 0, "failed reminder: no KV change");
    const retriedReminder = await runAt(h, T0 + 80 * MIN);
    check(retriedReminder.sent[0]?.title === "Lab still offline", "failed reminder: retried on the next run");
    h.d1.rows = [row("src-1", T0 + 84 * MIN)];
    h.replies = ["throw"];
    const failedRecovery = await runAt(h, T0 + 85 * MIN);
    check(failedRecovery.sent.length === 0 && failedRecovery.writes.length === 0, "failed recovery: no KV change");
    h.d1.rows = [row("src-1", T0 + 89 * MIN)];
    const retriedRecovery = await runAt(h, T0 + 90 * MIN);
    check(
      retriedRecovery.sent[0]?.title === "Lab back online" &&
        retriedRecovery.sent[0].body === "Homelab is back online after 89 minutes offline.",
      `failed recovery: retried next run ${JSON.stringify(retriedRecovery.sent[0]?.body)}`,
    );
    check(noTopic(h.logs), "no log line carries the topic");
  });

  await scenario("AC5: recovery after a failed first alert sends no message", async () => {
    const h = harness();
    h.d1.rows = [row("src-1", T0)];
    h.replies = ["500"];
    await runAt(h, T0 + 15 * MIN);
    h.d1.rows = [row("src-1", T0 + 18 * MIN)];
    const r = await runAt(h, T0 + 20 * MIN);
    check(h.sent.length === 0 && r.attempts.length === 0, "neither an offline retry nor a recovery is sent");
    check(h.kv.writes().length === 0, "no KV change across both runs");
  });

  await scenario("AC5: D1 read failure ends the run safely", async () => {
    const h = harness();
    h.d1.fail = true;
    let threw = false;
    await runAt(h, T0 + 15 * MIN).catch(() => {
      threw = true;
    });
    check(!threw, "the check completes without throwing");
    check(
      deepEqual(h.logs, ["error [deadman] source read failed (Error); no alerts this run"]) && noTopic(h.logs),
      `one log line without the topic ${JSON.stringify(h.logs)}`,
    );
    check(h.attempts.length === 0 && h.kv.ops.length === 0, "no send, no KV operation");
  });

  await scenario("AC5: KV failures are isolated per source", async () => {
    const h = harness();
    const key = (id: string) => DEADMAN_STATE_PREFIX + id;
    h.kv.store.set(key("src-c"), JSON.stringify({ staleLastSeenAt: T0 - 30 * MIN, lastSentAt: T0 - 10 * MIN }));
    h.kv.failGet.add(key("src-a"));
    h.kv.failPut.add(key("src-b"));
    h.kv.failDelete.add(key("src-c"));
    h.d1.rows = [
      row("src-a", T0 - 60 * MIN, "Alpha"),
      row("src-b", T0 - 60 * MIN, "Bravo"),
      row("src-c", T0 - 1 * MIN, "Charlie"),
      row("src-d", T0 - 60 * MIN, "Delta"),
    ];
    const r = await runAt(h, T0);
    const errors = r.logs.filter((l) => l.startsWith("error "));
    check(
      deepEqual(errors, [
        "error [deadman] state read failed for source src-a (Error); skipped this run",
        "error [deadman] state write failed for source src-b (Error); a later run may repeat the message",
        "error [deadman] state delete failed for source src-c (Error); a later run may repeat the message",
      ]),
      `three failure lines ${JSON.stringify(errors)}`,
    );
    check(noTopic(r.logs), "no log line carries the topic");
    check(
      deepEqual(
        r.attempts.map((m) => `${m.title}: ${m.body.split(" ")[0]}`),
        ["Lab offline: Bravo", "Lab back online: Charlie", "Lab offline: Delta"],
      ),
      `src-a skipped; src-b, src-c and src-d still checked ${JSON.stringify(r.attempts.map((m) => m.title))}`,
    );
    check(h.kv.store.has(key("src-d")) && !h.kv.store.has(key("src-b")), "src-d recorded; src-b has no state");
    check(h.kv.store.has(key("src-c")), "src-c state remains after the failed delete");
    h.kv.failPut.clear();
    const again = await runAt(h, T0 + 5 * MIN);
    check(
      again.sent.some((m) => m.body.startsWith("Bravo")),
      "after a failed write a later run may repeat the alert (it does, for src-b)",
    );
  });

  // ── AC6 ────────────────────────────────────────────────────────────────────
  await scenario("AC6: unset and empty topics each log once and skip sending", async () => {
    for (const topic of [undefined, "", "   "]) {
      const h = harness(topic);
      h.d1.rows = [row("src-1", T0 - 60 * MIN)];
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
      check(h.attempts.length === 0 && h.d1.calls.length === 0 && h.kv.ops.length === 0, `topic ${JSON.stringify(topic)}: nothing read or sent`);
    }
  });

  // ── AC7 (local D1: the shipped SQL decides eligibility) ────────────────────
  const realNow = Date.now() + 60 * MIN; // the seeded demo lab (last seen ~now) is offline by then

  await scenario("AC7: null heartbeats and the demo user never alert; two users' sources each alert on their own", async () => {
    await db.prepare("DELETE FROM lab_sources WHERE user_id <> ?").bind(DEMO_USER_ID).run();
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
    const bodies = h.sent.map((m) => m.body);
    check(h.sent.length === 2, `exactly two alerts (${h.sent.length})`);
    check(
      /^Alpha lab was last seen 90 minutes ago, at \d{4}-\d\d-\d\d \d\d:\d\d Asia\/Manila\.$/.test(bodies[0] ?? ""),
      `user A's source alerts in A's timezone: ${JSON.stringify(bodies[0])}`,
    );
    check(
      /^Beta lab was last seen 90 minutes ago, at \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/.test(bodies[1] ?? ""),
      `user B's source alerts in UTC (no settings row): ${JSON.stringify(bodies[1])}`,
    );
    check(
      deepEqual([...h.kv.store.keys()].sort(), [`${DEADMAN_STATE_PREFIX}a-1`, `${DEADMAN_STATE_PREFIX}b-1`]),
      "state recorded per source, for a-1 and b-1 only",
    );
    check(!bodies.some((b) => b.startsWith("Demo") || b.startsWith("Beta spare")), "no demo or null-heartbeat alert");
  });

  await scenario("AC7: evaluates up to 100 eligible sources and reports overflow", async () => {
    await db.prepare("DELETE FROM lab_sources WHERE user_id <> ?").bind(DEMO_USER_ID).run();
    const stale = realNow - 90 * MIN;
    // Ineligible rows whose ids sort FIRST: a LIMIT applied before the filter would let them crowd out real ones.
    for (let i = 1; i <= 5; i++) {
      await addSource(db, `aaa-null-${i}`, "user-a", `aaa-null-${i}`, null);
      await addSource(db, `aab-demo-${i}`, DEMO_USER_ID, `aab-demo-${i}`, stale);
    }
    const ids = Array.from({ length: 100 }, (_, i) => `src-${String(i + 1).padStart(3, "0")}`);
    const shuffled = ids.map((id, i) => ({ id, k: (i * 37) % 101 })).sort((x, y) => x.k - y.k).map((x) => x.id);
    check(!deepEqual(shuffled, ids), "eligible sources are inserted out of id order");
    for (const [i, id] of shuffled.entries()) await addSource(db, id, i % 2 === 0 ? "user-a" : "user-b", id, stale);

    const at100 = realHarness(db, realNow).h;
    await at100.run();
    const labels100 = at100.sent.map((m) => m.body.split(" ")[0]);
    check(deepEqual(labels100, ids), `100 eligible: all 100 checked in id order (${labels100.length})`);
    check(!at100.logs.some((l) => l.includes("more than")), "100 eligible: no overflow log");

    await addSource(db, "src-050b", "user-b", "src-050b", stale);
    const at101 = realHarness(db, realNow).h;
    await at101.run();
    const want = [...ids, "src-050b"].sort().slice(0, 100);
    const labels101 = at101.sent.map((m) => m.body.split(" ")[0]);
    check(deepEqual(labels101, want), `101 eligible: the first 100 by id are checked, src-100 is not (${labels101.length})`);
    const overflow = at101.logs.filter((l) => l.includes("more than"));
    check(
      deepEqual(overflow, ["error [deadman] more than 100 eligible lab sources; checked the first 100"]),
      `101 eligible: exactly one overflow log ${JSON.stringify(overflow)}`,
    );
    await db.prepare("DELETE FROM lab_sources WHERE user_id <> ?").bind(DEMO_USER_ID).run();
    await db.prepare("DELETE FROM lab_sources WHERE id LIKE 'aab-demo-%'").run();
  });

  // ── AC8 ────────────────────────────────────────────────────────────────────
  await scenario("AC8: dead-man check uses one bounded read and keeps the topic private", async () => {
    // Shape of the one statement (fake D1).
    const h = harness();
    h.d1.rows = [row("src-1", T0), row("src-2", T0 - 120 * MIN), row("src-3", T0 + 14 * MIN)];
    h.kv.store.set(`${DEADMAN_STATE_PREFIX}src-3`, JSON.stringify({ staleLastSeenAt: T0 - 20 * MIN, lastSentAt: T0 }));
    await runAt(h, T0 + 15 * MIN);
    const call = h.d1.calls[0];
    const sql = call?.sql ?? "";
    check(h.d1.calls.length === 1 && h.attempts.length === 3, `one D1 statement for a run with three sends (${h.d1.calls.length})`);
    check(/^SELECT\b/i.test(sql) && !/\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|DROP|ALTER)\b/i.test(sql), "it is a read, with no write");
    check(/\bJOIN user_settings AS us ON us\.user_id = s\.user_id\b/.test(sql) && /\bus\.timezone\b/.test(sql), "joined to user_settings.timezone");
    const where = sql.indexOf("WHERE");
    const order = sql.indexOf("ORDER BY s.id");
    const limit = sql.search(/LIMIT 101$/);
    check(
      where > 0 && order > where && limit > order &&
        sql.slice(where, order).includes("s.last_seen_at IS NOT NULL") &&
        sql.slice(where, order).includes("s.user_id <> ?"),
      "excludes null heartbeats and the demo user, then orders by source id, then LIMIT 101",
    );
    check(deepEqual(call?.params, [DEMO_USER_ID]) && DEMO_USER_ID === "demo0000-0000-7000-8000-000000000000", "binds the demo user id");

    // The same statement on the real schema writes nothing.
    await addUser(db, "user-c", null);
    await addSource(db, "c-1", "user-c", "Charlie lab", realNow - 90 * MIN);
    const real = realHarness(db, realNow);
    await real.h.run();
    check(
      real.calls.length === 1 && real.calls[0]?.sql === DEADMAN_SOURCES_SQL && real.calls[0].changes === 0 && real.calls[0].rowsWritten === 0,
      `local D1: one statement, 0 changes, 0 rows written (${JSON.stringify(real.calls.map((c) => [c.changes, c.rowsWritten]))})`,
    );
    check(real.h.sent.length === 1, "local D1: the statement runs on the real schema and finds the stale source");

    // GET /api/lab from the built Worker, with the topic set as a secret.
    const email = "deadman-check@example.test";
    const workerEnv = { ...env, DB: db, DEV_AUTH_EMAIL: email, DEADMAN_NTFY_TOPIC: TOPIC };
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
    check(alerted.sent.some((m) => m.body.startsWith("Dev lab")), "the dev user's source has an alert outstanding");
    const lab = await get("/api/lab");
    check(lab.value.status === 200 && lab.value.text.includes("Dev lab"), `GET /api/lab answers 200 with the source (${lab.value.status})`);
    check(
      !lab.value.text.includes(TOPIC) && !lab.value.headers.includes(TOPIC),
      "GET /api/lab: the topic is not in the response body or headers",
    );

    // Every log line captured across every scenario, the built Worker's included.
    check(allLogs.length > 0 && noTopic(allLogs), `the topic is in none of ${allLogs.length} captured log lines`);

    const pkg = JSON.parse(await fs.readFile(new URL("package.json", apiDir), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    check(
      deepEqual(Object.keys(pkg.dependencies ?? {}).sort(), BASELINE_DEPENDENCIES) &&
        deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), BASELINE_DEV_DEPENDENCIES),
      "apps/api/package.json gains no dependency",
    );
  });
}

await main();
