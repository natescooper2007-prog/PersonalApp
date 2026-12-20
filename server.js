require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createDatabase } = require("./core/database");
const { createUserStore } = require("./core/user-store");
const { createAuth, publicUser } = require("./core/auth");
const { SECTIONS, sectionPath, publicSections } = require("./core/sections");
const time = require("./core/time");
const { startBrightspaceScheduler } = require("./core/brightspace-sync");
const { createEmailWebhookRouter } = require("./sections/school/email-webhook");
const { createGarminService, startGarminScheduler } = require("./core/garmin-sync");
const { startApplicationsSheetScheduler } = require("./core/work-applications-sync");
const { createSheetsClient } = require("./core/google-sheets");
const { startGroceryClearScheduler } = require("./core/grocery-clear");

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
  sections = SECTIONS,
  emailWebhookSecret,
  emailExtractor,
  garminService,
  now
} = {}) {
  const app = express();
  const garmin = garminService || createGarminService({ database });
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

  const registrySource =
    `export const sections = ${JSON.stringify(publicSections(sections), null, 2)};\n`;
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

  // Gmail Apps Script has no app session; this endpoint authenticates with its own secret.
  app.use("/api/school/email", createEmailWebhookRouter({
    database,
    ...(emailWebhookSecret !== undefined && { webhookSecret: emailWebhookSecret }),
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

  // ---- Everything below needs a logged-in user ----
  app.use("/api", auth.requireUser, (req, _res, next) => {
    // "Today" always means today in the user's own time zone, computed here on the server.
    req.now = () => new Date(now ? now() : Date.now());
    req.today = () => time.today(req.user.time_zone, new Date(now ? now() : Date.now()));
    next();
  });

  app.get("/api/session", (req, res) => {
    const { date, start, end } = req.today();
    res.json({
      user: publicUser(req.user),
      today: { date, start: start.toISOString(), end: end.toISOString() }
    });
  });

  for (const section of sections) {
    if (section.createRouter) {
      app.use(`/api/${section.id}`, section.createRouter({
        database,
        ...(section.id === "workouts" && { garmin })
      }));
    }
  }

  app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));

  // The app shell: every section page is the same HTML; public/js/app.js picks the view.
  const pagePaths = [
    "/more",
    ...sections.map(sectionPath),
    // Sections with sub-pages (e.g. /workouts/log/12) get the same shell; the view routes them.
    ...sections.filter((section) => section.subpages && section.id !== "home")
      .map((section) => `${sectionPath(section)}/*`)
  ];
  app.get(pagePaths, auth.requireUserPage, (_req, res) => {
    res.set("Cache-Control", "no-cache");
    res.sendFile(path.join(PUBLIC_DIR, "index.html"));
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
  const garmin = createGarminService({ database });
  const app = createApp({ database, garminService: garmin });
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(`Personal hub listening on http://localhost:${port}`);
    if (process.env.BRIGHTSPACE_FEED_URL) {
      startBrightspaceScheduler({ database });
    } else {
      console.info("Brightspace sync is disabled; BRIGHTSPACE_FEED_URL is unset.");
    }
    if (garmin.configured) {
      startGarminScheduler({ service: garmin });
    } else {
      console.info("Garmin sync is disabled; GARMIN_API_KEY is unset.");
    }
    if (!startApplicationsSheetScheduler({ database, sheets: createSheetsClient() })) {
      console.info("Applications sheet sync is disabled; the Google Sheet is not configured.");
    }
    if (!startGroceryClearScheduler({ database })) {
      console.info("Grocery end-of-day clear is disabled; the recipe site is not configured.");
    }
  });
}

module.exports = { createApp };
