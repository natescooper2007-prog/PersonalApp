require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createDatabase } = require("./core/database");
const { createUserStore } = require("./core/user-store");
const { createAuth, publicUser } = require("./core/auth");
const { SECTIONS, apiFeature, featuresNeeding, pageFeature, publicRegistry, sectionRouters } = require("./core/features");
const { createGoogleCalendarService } = require("./core/google-calendar");
const { addGoogleRoutes } = require("./sections/school/google-routes");
const time = require("./core/time");
const { startBrightspaceScheduler } = require("./core/brightspace-sync");
const { createEmailWebhookRouter } = require("./sections/school/email-webhook");
const { createGarminService, startGarminScheduler } = require("./core/garmin-sync");
const { startApplicationsSheetScheduler } = require("./core/work-applications-sync");
const { startGroceryClearScheduler } = require("./core/grocery-clear");
const { createOuraService, startOuraScheduler } = require("./core/oura-sync");
const { createMealSync, startMealSyncScheduler } = require("./core/meal-sync");
const { createWorkoutPlanSync, startWorkoutPlanSyncScheduler } = require("./core/workout-plan-sync");
const { recipeUrlResolver } = require("./sections/cooking/routes");
const { createOuraCallbackRouter } = require("./sections/plan-workouts/routes");
const { createConnections } = require("./core/connections");
const { moveEnvToOwner } = require("./core/connections-env");
const { AccountError, inviteStatus, joinWithInvite } = require("./core/accounts");
const { createRateLimiter } = require("./core/rate-limit");
const { featureAccess } = require("./core/feature-access");

// "Last active" on the Admin list: written at most once every few minutes per person.
const SEEN_EVERY_MS = 5 * 60 * 1000;

const PUBLIC_DIR = path.join(__dirname, "public");

const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: https:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin"
};

// Hash of every file in public/ (plus the generated section registry). Stamped into sw.js
// so any change to the front end makes installed apps pick up fresh files.
function computeBuildId(extra = "") {
  const hash = crypto.createHash("sha256").update(extra);
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name !== ".DS_Store") {
        hash.update(path.relative(PUBLIC_DIR, full)).update(fs.readFileSync(full));
      }
    }
  };
  walk(PUBLIC_DIR);
  return hash.digest("hex").slice(0, 12);
}

function createApp({
  database,
  store = createUserStore(database),
  sessionSecret,
  secureCookies,
  sections = sectionRouters(),
  emailExtractor,
  garminService,
  ouraService,
  googleCalendarService,
  mealSyncService,
  workoutSyncService,
  connections = database ? createConnections({ database }) : null,
  joinLimit = 10,
  now
} = {}) {
  const app = express();
  const garmin = garminService || createGarminService({ database, connections });
  const oura = ouraService || createOuraService({ database });
  // One Google client and one Meals sync (its per-person queue) for the routes and the timer.
  const googleCalendar = googleCalendarService || createGoogleCalendarService({ database });
  const mealSync = mealSyncService || (database
    ? createMealSync({ database, googleCalendar, recipeUrlFor: recipeUrlResolver(connections) })
    : null);
  const workoutSync = workoutSyncService || (database ? createWorkoutPlanSync({ database, googleCalendar }) : null);
  const clock = () => new Date(now ? now() : Date.now());
  const joins = createRateLimiter({ max: joinLimit, windowMs: 60 * 60 * 1000, ...(now && { now }) });
  const auth = createAuth({
    store,
    ...(sessionSecret !== undefined && { sessionSecret }),
    ...(secureCookies !== undefined && { secureCookies }),
    ...(now && { now })
  });

  app.disable("x-powered-by");
  // Render sits behind one proxy; this makes req.ip the real client for login rate limiting.
  if (process.env.NODE_ENV === "production") app.set("trust proxy", 1);

  app.use((_req, res, next) => {
    res.set(SECURITY_HEADERS);
    next();
  });
  app.use(express.json({ limit: "256kb" }));

  // ---- Public routes (no login, no database) ----
  app.get("/healthz", (_req, res) => res.type("text").send("ok"));

  // The feature registry (core/features.js) for the browser: nav, More, Home cards and
  // Settings read it, together with the session's list of features that are on.
  const registrySource =
    `export const features = ${JSON.stringify(publicRegistry(), null, 2)};\n` +
    "export const sections = features.filter((feature) => !feature.parent);\n";
  const serviceWorkerSource = fs.readFileSync(path.join(PUBLIC_DIR, "sw.js"), "utf8")
    .replace('const BUILD_ID = "__BUILD_ID__";', `const BUILD_ID = "${computeBuildId(registrySource)}";`);

  app.get("/sw.js", (_req, res) => {
    res.set("Cache-Control", "no-cache");
    res.type("text/javascript").send(serviceWorkerSource);
  });
  app.get("/js/section-registry.js", (_req, res) => {
    res.set("Cache-Control", "no-cache");
    res.type("text/javascript").send(registrySource);
  });

  app.use(express.static(PUBLIC_DIR, { index: false }));

  // Gmail Apps Script has no app session; each person's script sends their own intake token.
  app.use("/api/school/email", createEmailWebhookRouter({
    database,
    connections,
    ...(emailExtractor && { emailExtractor }),
    ...(now && { now })
  }));

  // ---- Login state is only looked up past this point ----
  app.use(auth.loadUser);

  app.post("/api/auth/login", auth.login);
  app.post("/api/auth/logout", auth.logout);

  app.get("/login", (req, res) => {
    if (req.user) return res.redirect(303, "/");
    res.set("Cache-Control", "no-cache");
    return res.sendFile(path.join(PUBLIC_DIR, "login.html"));
  });

  // ---- Invites: /join?token=… (no public sign-up) and the privacy page ----
  app.get("/join", (req, res) => {
    if (req.user) return res.redirect(303, "/");
    res.set("Cache-Control", "no-cache");
    return res.sendFile(path.join(PUBLIC_DIR, "join.html"));
  });
  app.get("/privacy", (_req, res) => {
    res.set("Cache-Control", "no-cache");
    return res.sendFile(path.join(PUBLIC_DIR, "privacy.html"));
  });

  const joinRoute = (handler) => async (req, res, next) => {
    if (!database) return res.status(503).json({ error: "Database is unavailable." });
    if (!joins.take(auth.clientKey(req))) {
      return res.status(429).json({ error: "Too many tries. Wait an hour and try again." });
    }
    try {
      return await handler(req, res);
    } catch (error) {
      if (error instanceof AccountError) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  };
  app.get("/api/auth/invite", joinRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await inviteStatus(database, req.query.token, clock()));
  }));
  app.post("/api/auth/join", joinRoute(async (req, res) => {
    if (!auth.configured) return res.status(503).json({ error: "Sign-up is unavailable: SESSION_SECRET isn't set." });
    const user = await joinWithInvite(database, {
      token: req.body?.token,
      username: req.body?.username,
      password: req.body?.password,
      timeZone: req.body?.timeZone
    }, clock());
    await auth.startSession(res, user.id);
    res.status(201).json({ user: publicUser(user) });
  }));

  const seen = new Map();
  const markSeen = (userId) => {
    if (!database) return;
    const at = clock().getTime();
    if (at - (seen.get(String(userId)) || 0) < SEEN_EVERY_MS) return;
    seen.set(String(userId), at);
    database.query("UPDATE users SET last_seen_at = $2 WHERE id = $1", [userId, clock()])
      .catch((error) => console.error("Saving last active failed:", error.code || error.message));
  };

  // ---- Everything below needs a logged-in user ----
  app.use("/api", auth.requireUser, (req, _res, next) => {
    // "Today" always means today in the user's own time zone, computed here on the server.
    req.now = () => new Date(now ? now() : Date.now());
    req.today = () => time.today(req.user.time_zone, new Date(now ? now() : Date.now()));
    // The features this person has on (core/feature-access.js), looked up once per request.
    let access = null;
    req.features = () => {
      access ||= featureAccess(database, req.user);
      return access;
    };
    markSeen(req.user.id);
    next();
  });

  app.get("/api/session", async (req, res, next) => {
    try {
      const { date, start, end } = req.today();
      const features = await req.features();
      res.json({
        user: publicUser(req.user),
        // Every feature id that's on (sections and parts), and the 3 in the bottom bar.
        features: [...features.on],
        nav: features.nav,
        canReorder: features.canReorder,
        today: { date, start: start.toISOString(), end: end.toISOString() }
      });
    } catch (error) {
      next(error);
    }
  });

  // Google sign-in (/api/school/google/…, the registered redirect URI) for anyone with a feature
  // that uses Google Calendar: School's calendar or Cooking's Meal plan.
  const googleFeatures = featuresNeeding("google_calendar");
  app.use("/api/school/google", async (req, res, next) => {
    try {
      const { on } = await req.features();
      if (!googleFeatures.some((id) => on.has(id))) return res.status(404).json({ error: "Not found." });
      return next();
    } catch (error) {
      return next(error);
    }
  }, addGoogleRoutes(express.Router(), {
    googleCalendar,
    secureCookies: secureCookies ?? process.env.NODE_ENV === "production",
    prefix: ""
  }));

  // Oura's redirect URI (/api/oura/callback) sits outside /api/plan-workouts; same gate.
  app.use("/api/oura", async (req, res, next) => {
    try {
      const { on } = await req.features();
      if (!on.has("plan-workouts") || !on.has("plan-workouts.oura")) return res.status(404).json({ error: "Not found." });
      return next();
    } catch (error) {
      return next(error);
    }
  }, createOuraCallbackRouter({ database, oura, ...(secureCookies !== undefined && { secureCookies }) }));

  for (const section of sections) {
    if (section.createRouter) {
      // A section or part that's off for this person (or Admin, for members) answers 404.
      const gate = async (req, res, next) => {
        try {
          const { on } = await req.features();
          if (!on.has(section.id)) return res.status(404).json({ error: "Not found." });
          const part = apiFeature(section.id, req.path.split("/")[1] || "");
          if (part && !on.has(part.id)) return res.status(404).json({ error: "Not found." });
          return next();
        } catch (error) {
          return next(error);
        }
      };
      app.use(`/api/${section.id}`, gate, section.createRouter({
        database,
        ...(connections && { connections }),
        ...(section.id === "workouts" && { garmin }),
        ...(section.id === "cooking" && { googleCalendar, mealSync }),
        ...(section.id === "plan-workouts" && { oura, googleCalendar, workoutSync, ...(secureCookies !== undefined && { secureCookies }) }),
        ...(section.id === "settings" && { auth, garmin, oura, googleCalendar }),
        ...(section.id === "admin" && now && { now })
      }));
    }
  }

  app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));

  // The app shell: every section page is the same HTML; public/js/app.js picks the view.
  // A page of a feature that's off gets the same shell with 404; the app says so.
  const pagePaths = [
    "/more",
    ...SECTIONS.map((section) => section.route),
    // Sections with sub-pages (e.g. /workouts/log/12) get the same shell; the view routes them.
    ...SECTIONS.filter((section) => section.subpages && section.route !== "/").map((section) => `${section.route}/*`)
  ];
  app.get(pagePaths, auth.requireUserPage, async (req, res, next) => {
    try {
      const match = req.path === "/more" ? null : pageFeature(req.path);
      let status = 200;
      if (match) {
        const { on } = await featureAccess(database, req.user);
        if (!on.has(match.section.id) || (match.part && !on.has(match.part.id))) status = 404;
      }
      res.set("Cache-Control", "no-cache");
      res.status(status).sendFile(path.join(PUBLIC_DIR, "index.html"));
    } catch (error) {
      next(error);
    }
  });

  app.use((_req, res) => res.status(404).type("text").send("Not found"));

  app.use((error, req, res, _next) => {
    console.error(error);
    const status = error.status || error.statusCode || 500;
    const message = status < 500 ? error.message || "Bad request." : "Something went wrong.";
    if (req.path.startsWith("/api/")) return res.status(status).json({ error: message });
    return res.status(status).type("text").send(message);
  });

  return app;
}

if (require.main === module) {
  const database = createDatabase();
  const connections = createConnections({ database });
  const garmin = createGarminService({ database, connections });
  const oura = createOuraService({ database });
  const googleCalendar = createGoogleCalendarService({ database });
  const mealSync = createMealSync({ database, googleCalendar, recipeUrlFor: recipeUrlResolver(connections) });
  const workoutSync = createWorkoutPlanSync({ database, googleCalendar });
  const app = createApp({
    database, connections, garminService: garmin, ouraService: oura, googleCalendarService: googleCalendar,
    mealSyncService: mealSync, workoutSyncService: workoutSync
  });
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, async () => {
    console.log(`Personal hub listening on http://localhost:${port}`);
    // Once: the old per-person variables become the owner's connections. Never logs values.
    try {
      await moveEnvToOwner({ database, connections });
    } catch (error) {
      console.error("Moving environment variables into the owner's connections failed:", error.message);
    }
    // Each job runs for everyone who has that connection, one person after another.
    startBrightspaceScheduler({ database, connections });
    startGarminScheduler({ service: garmin });
    startOuraScheduler({ service: oura });
    startMealSyncScheduler({ service: mealSync });
    startWorkoutPlanSyncScheduler({ service: workoutSync });
    startApplicationsSheetScheduler({ database, connections });
    startGroceryClearScheduler({ database, connections });
  });
}

module.exports = { createApp };
