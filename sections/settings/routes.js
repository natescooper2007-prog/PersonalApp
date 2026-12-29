// API routes for Settings, mounted at /api/settings behind login: your account,
// your connections, which of your features you see, your bottom bar (if the owner
// allows it), Home's Get started list, and your Claude use this month.
// Secrets saved here are encrypted and never sent back: only "saved, ends in …".
const express = require("express");
const {
  AccountError,
  changePassword,
  deleteOwnAccount,
  exportData,
  logOutEverywhere,
  setTimeZone
} = require("../../core/accounts");
const { usageFor } = require("../../core/claude-usage");
const { ConnectionError, KINDS, createConnections } = require("../../core/connections");
const { FeatureError, ownView, saveHidden, saveOwnNav } = require("../../core/feature-access");
const { FEATURES, featuresNeeding, getFeature } = require("../../core/features");
const { syncUserFeed } = require("../../core/brightspace-sync");
const { RecipeSiteError, createRecipeSiteClient } = require("../../core/recipe-site");
const { SheetsError, createSheetsClient, serviceAccountEmail } = require("../../core/google-sheets");
const { GarminError } = require("../../core/garmin");
const { createChecklistSheets } = require("../../core/dragonvale-checklist");
const { PortfolioError, loadPortfolio } = require("../../core/portfolio");
const { tabName } = require("../../core/work-sync");
const { createGoogleCalendarService } = require("../../core/google-calendar");
const { createGarminService } = require("../../core/garmin-sync");
const { createOuraService } = require("../../core/oura-sync");

// A connection card shows only while a feature that needs it (core/features.js) is on.
const shownFor = (on) => (kind) => featuresNeeding(kind).some((id) => on.has(id));

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// deps: database, auth (for this device's session), garmin,
// googleCalendar, checks (tests: stand-ins for the "Check now" calls).
function createRouter({
  database,
  auth = null,
  connections = database ? createConnections({ database }) : null,
  garmin = database ? createGarminService({ database, connections }) : null,
  googleCalendar = database ? createGoogleCalendarService({ database }) : null,
  oura = database ? createOuraService({ database }) : null,
  checks = {}
} = {}) {
  const router = express.Router();
  const route = (handler) => async (req, res, next) => {
    try {
      if (!database) throw httpError(503, "Database is unavailable.");
      await handler(req, res);
    } catch (error) {
      if (error instanceof AccountError || error instanceof ConnectionError || error instanceof FeatureError) {
        return res.status(error.status).json({ error: error.message });
      }
      next(error);
    }
  };

  // ---- Account ----

  router.get("/account", route(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({
      username: req.user.username,
      timeZone: req.user.time_zone,
      role: req.user.role,
      usage: await usageFor(database, req.user.id, { now: req.now() })
    });
  }));

  router.post("/account/password", route(async (req, res) => {
    await changePassword(database, req.user.id, { current: req.body?.current, next: req.body?.next }, auth?.currentTokenHash(req));
    res.json({ ok: true });
  }));

  router.put("/account/time-zone", route(async (req, res) => {
    await setTimeZone(database, req.user.id, req.body?.timeZone);
    res.json({ ok: true, timeZone: req.body.timeZone });
  }));

  router.post("/account/logout-everywhere", route(async (req, res) => {
    await logOutEverywhere(database, req.user.id);
    auth?.clearCookie(res);
    res.status(204).end();
  }));

  router.get("/account/export", route(async (req, res) => {
    const data = await exportData(database, req.user.id, req.now());
    res.set("Cache-Control", "no-store");
    res.set("Content-Disposition", `attachment; filename="hub-data-${req.today().date}.json"`);
    res.type("application/json").send(JSON.stringify(data, null, 2));
  }));

  // { password } — deletes the account and everything in it (ON DELETE CASCADE).
  router.post("/account/delete", route(async (req, res) => {
    await deleteOwnAccount(database, req.user.id, req.body?.password);
    auth?.clearCookie(res);
    res.status(204).end();
  }));

  // ---- Sections: hide features you were given (never turn on one you weren't) ----

  // { features: [{ id, on }] (only what the owner gave you), nav, canReorder }
  router.get("/sections", route(async (req, res) => {
    res.json(await ownView(database, req.user));
  }));

  // { hidden: [ids] }
  router.put("/sections", route(async (req, res) => {
    res.json(await saveHidden(database, req.user, req.body?.hidden));
  }));

  // { items: [3 section ids] }: only while the owner lets you reorder your bar.
  router.put("/nav", route(async (req, res) => {
    res.json(await saveOwnNav(database, req.user, req.body?.items));
  }));

  // ---- Get started (Home): features that are on but still need their connection ----

  async function dismissedKinds(userId) {
    const { rows } = await database.query(
      "SELECT value FROM user_settings WHERE user_id = $1 AND key = 'setup_dismissed'",
      [userId]
    );
    return new Set(Array.isArray(rows[0]?.value) ? rows[0].value : []);
  }

  router.get("/setup", route(async (req, res) => {
    const { on } = await req.features();
    const saved = await connections.list(req.user.id);
    let calendarConnected = true;
    if (FEATURES.some((feature) => feature.setup?.kind === "google_calendar" && on.has(feature.id))) {
      try {
        const status = googleCalendar ? await googleCalendar.getStatus(req.user.id) : null;
        // Meal plan also needs Google's permission for the Meals calendar.
        calendarConnected = !status || (status.connected &&
          (!(on.has("cooking.mealplan") || on.has("plan-workouts.plan")) || status.canWriteMeals !== false));
      } catch {
        calendarConnected = true; // Unknown: don't nag.
      }
    }
    let ouraConnected = true;
    if (oura && on.has("plan-workouts.oura")) {
      try {
        const status = await oura.getStatus(req.user.id);
        ouraConnected = !status.configured || (status.connected && !status.reconnect);
      } catch {
        ouraConnected = true; // Unknown: don't nag.
      }
    }
    const dismissed = await dismissedKinds(req.user.id);
    const items = new Map();
    for (const feature of FEATURES) {
      const setup = feature.setup;
      if (!setup || !on.has(feature.id) || dismissed.has(setup.kind)) continue;
      const done = setup.kind === "google_calendar" ? calendarConnected
        : setup.kind === "oura" ? ouraConnected
          : saved[setup.kind]?.saved;
      if (done) continue;
      const name = `${getFeature(feature.parent)?.title || feature.title} · ${feature.title}`;
      const item = items.get(setup.kind);
      if (item) item.for += `, ${feature.title}`;
      else items.set(setup.kind, { kind: setup.kind, text: setup.text, for: name });
    }
    res.json({ items: [...items.values()] });
  }));

  router.post("/setup/:kind/dismiss", route(async (req, res) => {
    const kind = req.params.kind;
    if (!FEATURES.some((feature) => feature.setup?.kind === kind)) throw httpError(404, "Unknown connection.");
    const dismissed = await dismissedKinds(req.user.id);
    dismissed.add(kind);
    await database.query(
      `INSERT INTO user_settings (user_id, key, value) VALUES ($1, 'setup_dismissed', $2::jsonb)
       ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [req.user.id, JSON.stringify([...dismissed].sort())]
    );
    res.status(204).end();
  }));

  router.get("/usage", route(async (req, res) => {
    res.json(await usageFor(database, req.user.id, { now: req.now() }));
  }));

  // ---- Connections ----

  async function connectionsPayload(req) {
    const { on } = await req.features();
    const show = shownFor(on);
    const saved = await connections.list(req.user.id);
    let calendar = { configured: false, connected: false };
    try {
      if (googleCalendar) calendar = await googleCalendar.getStatus(req.user.id);
    } catch {
      // Calendar status is shown as unknown below.
    }
    let ouraStatus = { configured: false, connected: false };
    try {
      if (oura && show("oura")) ouraStatus = await oura.getStatus(req.user.id);
    } catch {
      // Shown as not set up below.
    }
    return {
      serviceAccountEmail: serviceAccountEmail(),
      webhookUrl: `${req.protocol}://${req.get("host")}/api/school/email/webhook`,
      connections: Object.fromEntries([
        ...KINDS.filter(show).map((kind) => [kind, saved[kind]]),
        ...(show("google_calendar")
          ? [["google_calendar", {
            ...calendar, school: on.has("school"), mealPlan: on.has("cooking.mealplan"), workoutPlan: on.has("plan-workouts.plan")
          }]]
          : []),
        ...(show("oura") ? [["oura", ouraStatus]] : [])
      ])
    };
  }

  // A connection whose features are all off for you is as good as unknown (404).
  const kindParam = async (req, value) => {
    if (!KINDS.includes(value) || !shownFor((await req.features()).on)(value)) throw httpError(404, "Unknown connection.");
    return value;
  };

  router.get("/connections", route(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await connectionsPayload(req));
  }));

  router.put("/connections/:kind", route(async (req, res) => {
    const kind = await kindParam(req, req.params.kind);
    if (kind === "email_intake") throw httpError(400, "Make a new token instead.");
    await connections.save(req.user.id, kind, req.body || {});
    res.json(await connectionsPayload(req));
  }));

  router.delete("/connections/:kind", route(async (req, res) => {
    await connections.remove(req.user.id, await kindParam(req, req.params.kind));
    res.json(await connectionsPayload(req));
  }));

  // Gmail intake: a new token, shown once (the old one stops working).
  router.post("/connections/email_intake/token", route(async (req, res) => {
    await kindParam(req, "email_intake");
    const token = await connections.newIntakeToken(req.user.id);
    res.set("Cache-Control", "no-store");
    res.json({ token, ...(await connectionsPayload(req)) });
  }));

  // "Check now": tries the connection and records the outcome. Messages are our own,
  // never a secret.
  const CHECKS = {
    async brightspace(userId) {
      const result = await syncUserFeed({ database, connections, userId });
      return result.skipped ? `Skipped: ${result.skipped}.` : `Synced: ${result.deadlinesAdded} added, ${result.deadlinesUpdated} updated.`;
    },
    async garmin(userId) {
      const result = await garmin.sync({ userId });
      return `Synced: ${result.added} new, ${result.updated} updated.`;
    },
    async recipe_site(userId, connection) {
      const items = await createRecipeSiteClient({ baseUrl: connection.config.url, apiKey: connection.secret }).listGrocery();
      return `Connected: ${items.length} item${items.length === 1 ? "" : "s"} on the grocery list.`;
    },
    async work_sheet(userId, connection) {
      const sheets = createSheetsClient({ spreadsheetId: connection.config.sheetId, tabs: connection.config.tabs });
      const tab = await sheets.getTab(tabName(sheets));
      if (!tab) throw httpError(404, `The sheet opened, but it has no tab called “${tabName(sheets)}”.`);
      return `Connected: found the “${tab.title}” tab.`;
    },
    async dragonvale_sheet(userId, connection) {
      const tabs = await createChecklistSheets(connection.config.sheetId).listTabs();
      return `Connected: ${tabs.length} tab${tabs.length === 1 ? "" : "s"}.`;
    },
    async budget_sheet(userId, connection) {
      const tabs = await createSheetsClient({ spreadsheetId: connection.config.sheetId }).listTabs();
      return `Connected: ${tabs.length} tab${tabs.length === 1 ? "" : "s"}.`;
    },
    async portfolio(userId, connection) {
      const { portfolio } = await loadPortfolio({ url: connection.config.url, apiKey: connection.secret || "" });
      return `Connected: ${portfolio.experience.length} experience item${portfolio.experience.length === 1 ? "" : "s"}.`;
    }
  };

  router.post("/connections/:kind/check", route(async (req, res) => {
    const kind = await kindParam(req, req.params.kind);
    const check = checks[kind] || CHECKS[kind];
    if (!check) throw httpError(400, "There's nothing to check for this one.");
    const connection = await connections.get(req.user.id, kind);
    if (!connection) throw httpError(409, "Save it first.");
    if (connection.unreadable) throw httpError(409, "The saved key can't be read (the server's encryption key changed). Save it again.");
    let message;
    let failure = null;
    try {
      message = await check(req.user.id, connection);
    } catch (error) {
      failure = error;
      // Our own messages (they never hold a secret); anything else stays generic.
      const ours = error.status || [GarminError, RecipeSiteError, PortfolioError, SheetsError].some((type) => error instanceof type);
      message = ours ? error.message : "The check failed. Try again in a minute.";
    }
    // Brightspace and Garmin record their own outcome; the rest are recorded here.
    if (!["brightspace", "garmin"].includes(kind)) await connections.record(req.user.id, kind, failure ? new Error(message) : null);
    res.json({ ok: !failure, message, ...(await connectionsPayload(req)) });
  }));

  return router;
}

module.exports = { createRouter };
