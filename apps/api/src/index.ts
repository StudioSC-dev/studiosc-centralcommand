import { Hono } from "hono";
import type { AppEnv, Bindings } from "./env";
import { sessionAuth } from "./middleware/auth";
import { demoReadOnly } from "./middleware/demo";
import { notFound, onError } from "./middleware/error";
import { securityHeaders } from "./middleware/security";
import { ok } from "./lib/response";
import { runRiotRefresh } from "./workers/riot-cron";
import { runCalendarRenewal } from "./workers/calendar-cron";
import { runNotificationPrune } from "./workers/notifications-cron";
import { runLinearRefresh } from "./workers/linear-cron";
import { runSlackRefresh } from "./workers/slack-cron";
import { runTrelloRefresh } from "./workers/trello-cron";
import { runTasksSync } from "./workers/tasks-cron";
import { dispatchCron, runDeadmanCheck } from "./workers/deadman-cron";
import { DEMO_USER_ID } from "./demo/constants";

import { authPublic, authGuarded } from "./routes/auth";
import { settings } from "./routes/settings";
import { dashboard } from "./routes/dashboard";
import { profile } from "./routes/profile";
import { summary } from "./routes/summary";
import { calendar, calendarList, calendarWebhook } from "./routes/calendar";
import { weather } from "./routes/weather";
import { fitness } from "./routes/fitness";
import { nutrition } from "./routes/nutrition";
import { sleep } from "./routes/sleep";
import { gaming } from "./routes/gaming";
import { news } from "./routes/news";
import { performance } from "./routes/performance";
import { tasks_routes } from "./routes/tasks";
import { insights } from "./routes/insights";
import { lab } from "./routes/lab";
import { labEvents, labIngest } from "./routes/lab-ingest";
import { trailhead } from "./routes/trailhead";
import { trailheadEvents } from "./routes/trailhead-ingest";
import { notificationRoutes } from "./routes/notifications";
import { focus } from "./routes/focus";
import { github } from "./routes/github";
import { linear } from "./routes/linear";
import { slack } from "./routes/slack";
import { trello } from "./routes/trello";
import { tickets } from "./routes/tickets";
import { push } from "./routes/push";

const app = new Hono<AppEnv>();

app.onError(onError);
app.notFound(notFound);

// Security headers on every response (HSTS/upgrade-insecure-requests gated to
// production inside the middleware). Must run first so it covers errors too.
app.use("*", securityHeaders);

// Public, unauthenticated health check (reachable in prod via the /api/* route).
app.get("/api/health", (c) => ok(c, { service: "centralcommand", status: "ok" }));

// Public auth routes — sign-in begins/ends here, so they sit OUTSIDE the session
// guard. A per-IP limiter is applied inside the group (see routes/auth.ts).
app.route("/api/auth", authPublic);

// Google Calendar push webhook — Google calls this unauthenticated, so it sits
// OUTSIDE the session guard. It self-authenticates via the per-channel token.
app.route("/api/calendar/notifications", calendarWebhook);

// Homelab telemetry ingest. The pusher is a container on a LAN with no cookie,
// so like the webhook above these sit OUTSIDE the session guard and authenticate
// themselves with a per-source bearer token. Mounted at explicit paths rather
// than as one `/api/lab` group, because GET /api/lab is guarded and must stay
// that way — see routes/lab-ingest.ts.
app.route("/api/lab/ingest", labIngest);
app.route("/api/lab/events", labEvents);

// Trailhead notifier push. Same shape as the lab ingest routes above: the
// notifier has no cookie and authenticates with its own per-source bearer
// token instead — see routes/trailhead-ingest.ts.
app.route("/api/trailhead/events", trailheadEvents);

// Everything below requires an authenticated session (cookie, Access JWT, or dev).
const api = new Hono<AppEnv>();
api.use("*", sessionAuth);
api.use("*", demoReadOnly); // demo sessions are read-only (blocks non-GET)
api.route("/auth", authGuarded);
api.route("/settings", settings);
api.route("/dashboard", dashboard);
api.route("/profile", profile);
api.route("/summary", summary);
api.route("/calendar", calendar);
api.route("/calendar/calendars", calendarList);
api.route("/weather", weather);
api.route("/fitness", fitness);
api.route("/nutrition", nutrition);
api.route("/sleep", sleep);
api.route("/gaming", gaming);
api.route("/news", news);
api.route("/performance", performance);
api.route("/tasks", tasks_routes);
api.route("/insights", insights);
api.route("/lab", lab);
api.route("/trailhead", trailhead);
api.route("/notifications", notificationRoutes);
api.route("/focus", focus);
api.route("/github", github);
api.route("/linear", linear);
api.route("/slack", slack);
api.route("/trello", trello);
api.route("/tickets", tickets);
api.route("/push", push);

// The single-host topology routes centralcommand.studiosc.dev/api/* to this Worker.
app.route("/api", api);

export default {
  fetch: app.fetch,
  // Each cron string runs only its own jobs (CRON_SCHEDULE in deadman-cron.ts):
  // the two daily crons run the refresh jobs, the 5-minute cron runs only the
  // dead-man check, and an unknown cron is logged and runs nothing.
  async scheduled(controller: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    dispatchCron(
      controller.cron,
      {
        riotRefresh: () => runRiotRefresh(env),
        calendarRenewal: () => runCalendarRenewal(env),
        notificationPrune: () => runNotificationPrune(env),
        linearRefresh: () => runLinearRefresh(env),
        slackRefresh: () => runSlackRefresh(env),
        trelloRefresh: () => runTrelloRefresh(env),
        tasksSync: () => runTasksSync(env),
        deadmanCheck: () => runDeadmanCheck(env, DEMO_USER_ID, controller.scheduledTime),
      },
      (promise) => ctx.waitUntil(promise),
      (line) => console.warn(line),
    );
  },
} satisfies ExportedHandler<Bindings>;
