// API for Plan Workouts, mounted at /api/plan-workouts behind login. server.js answers 404 for
// anyone who doesn't have the feature (and for /oura… without plan-workouts.oura).
// The Workouts calendar without quick logs: manual workouts (shared with Workouts) and Oura.
// Every query filters by req.user.id. Oura data never goes to Claude.
const crypto = require("node:crypto");
const express = require("express");
const { createOuraService } = require("../../core/oura-sync");
const { OuraError, pkcePair } = require("../../core/oura");
const { addManualRoutes, MANUAL_COLUMNS } = require("../workouts/manual-routes");
const { RUN_TILE_TYPE_KEYS, buildCalendar, daysBetween, monthRange, requireDatabase } = require("../workouts/routes");
const { addPlannedRoutes } = require("./planned-routes");

// Days since tiles, in display order.
const DAYS_SINCE_KINDS = ["run", "ride", "swim", "strength", "stretch", "other"];
const OURA_COOKIE = "hub_oura_oauth";
const OURA_COOKIE_SECONDS = 10 * 60;

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0) cookies.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return cookies;
}

function sameText(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function ouraCookie(value, secureCookies, maxAge) {
  return [
    `${OURA_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/api/oura",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    ...(secureCookies ? ["Secure"] : [])
  ].join("; ");
}

function sendOuraError(res, error, next) {
  if (error instanceof OuraError) return res.status(error.status).json({ error: error.message, code: error.code });
  return next(error);
}

function createRouter({
  database,
  oura = createOuraService({ database }),
  secureCookies = process.env.NODE_ENV === "production",
  // Planned workouts' Google sync (server.js passes the shared ones; tests pass fakes).
  googleCalendar = null,
  workoutSync = null,
  autoSyncPlans = true,
  logger = console
} = {}) {
  const router = express.Router();
  const ouraOn = async (req) => (await req.features()).on.has("plan-workouts.oura");
  const planned = addPlannedRoutes(router, { database, workoutSync, googleCalendar, ouraOn, autoSync: autoSyncPlans, logger });

  router.get("/", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const todayDate = req.today().date;
      const { rows } = await db.query(
        `SELECT kind, MAX(local_date)::text AS last_date FROM (
           SELECT CASE WHEN type_key = ANY($2::text[]) THEN 'run' ELSE category END AS kind, local_date
           FROM manual_workouts WHERE user_id = $1
           UNION ALL
           SELECT CASE WHEN type_key = ANY($2::text[]) THEN 'run' ELSE category END, local_date
           FROM oura_workouts WHERE user_id = $1
         ) AS sessions
         GROUP BY kind`,
        [req.user.id, RUN_TILE_TYPE_KEYS]
      );
      const last = new Map(rows.map((row) => [row.kind, String(row.last_date).slice(0, 10)]));
      // Multisport counts as "other" here: there are only six tiles.
      if (last.has("multisport") && !(last.get("other") >= last.get("multisport"))) last.set("other", last.get("multisport"));
      res.json({
        date: todayDate,
        daysSince: Object.fromEntries(DAYS_SINCE_KINDS.map((kind) => [
          kind,
          { lastDate: last.get(kind) || null, days: daysBetween(todayDate, last.get(kind)) }
        ])),
        oura: (await ouraOn(req)) ? await oura.getStatus(req.user.id) : null,
        google: await planned.googleStatus(req.user.id)
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/calendar", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const month = req.query.month === undefined ? req.today().date.slice(0, 7) : req.query.month;
      if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        return res.status(400).json({ error: "Choose a month as YYYY-MM." });
      }
      const { first, next: nextMonth } = monthRange(month);
      const values = [req.user.id, first, nextMonth];
      const [manual, ouraRows] = await Promise.all([
        db.query(
          `SELECT ${MANUAL_COLUMNS} FROM manual_workouts
           WHERE user_id = $1 AND local_date >= $2 AND local_date < $3`,
          values
        ),
        (await ouraOn(req))
          ? db.query(
            `SELECT oura_id, activity, type_key, category, label, start_time,
                    to_char(start_time_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS start_time_local,
                    local_date::text AS local_date, duration_seconds, distance_meters, calories, intensity
             FROM oura_workouts
             WHERE user_id = $1 AND local_date >= $2 AND local_date < $3`,
            values
          )
          : { rows: [] }
      ]);
      const calendar = buildCalendar({ month, manualRows: manual.rows, ouraRows: ouraRows.rows });
      // Planned workouts: outlined dots and their own list in the day panel (not in the totals).
      for (const plan of await planned.monthPlans(req.user.id, first, nextMonth, req.today().date)) {
        const day = (calendar.days[plan.date] ||= { categories: [], entries: [] });
        (day.planned ||= []).push(plan);
      }
      res.json(calendar);
    } catch (error) {
      next(error);
    }
  });

  addManualRoutes(router, { database });

  // ---- Oura ----

  router.get("/oura/status", async (req, res, next) => {
    try {
      res.json(await oura.getStatus(req.user.id));
    } catch (error) {
      next(error);
    }
  });

  router.post("/oura/sync", async (req, res, next) => {
    try {
      const result = await oura.sync({ userId: req.user.id });
      res.json({ ...result, status: await oura.getStatus(req.user.id) });
    } catch (error) {
      sendOuraError(res, error, next);
    }
  });

  // Starts Oura's sign-in. The state and PKCE verifier wait in a short-lived cookie that
  // only /api/oura/callback receives.
  router.get("/oura/connect", (req, res, next) => {
    try {
      const state = crypto.randomBytes(32).toString("base64url");
      const { verifier, challenge } = pkcePair();
      const url = oura.client.authorizationUrl({ state, codeChallenge: challenge });
      res.setHeader("Set-Cookie", ouraCookie(`${state}.${verifier}`, secureCookies, OURA_COOKIE_SECONDS));
      res.redirect(302, url);
    } catch (error) {
      if (error instanceof OuraError) return res.status(error.status).type("text").send(error.message);
      next(error);
    }
  });

  router.delete("/oura", async (req, res, next) => {
    try {
      await oura.disconnect(req.user.id);
      res.json(await oura.getStatus(req.user.id));
    } catch (error) {
      next(error);
    }
  });

  return router;
}

// /api/oura/callback (OURA_REDIRECT_URI): server.js mounts this behind login and the
// plan-workouts.oura feature. Back to Settings → Connections either way.
function createOuraCallbackRouter({
  database,
  oura = createOuraService({ database }),
  secureCookies = process.env.NODE_ENV === "production"
} = {}) {
  const router = express.Router();
  router.get("/callback", async (req, res) => {
    const saved = decodeURIComponent(parseCookies(req.headers.cookie).get(OURA_COOKIE) || "");
    const [state, verifier] = saved.split(".");
    res.setHeader("Set-Cookie", ouraCookie("", secureCookies, 0));
    const back = (result) => res.redirect(302, `/settings/connections?oura=${result}#oura`);
    if (!sameText(String(req.query.state || ""), state || "") || !verifier) return back("state");
    if (req.query.error || typeof req.query.code !== "string" || !req.query.code) return back("denied");
    try {
      await oura.connect(req.user.id, req.query.code, verifier);
    } catch (error) {
      if (!(error instanceof OuraError)) console.error("Oura connect failed:", error.message);
      return back("failed");
    }
    // The first sync runs in the background; the card shows its result.
    oura.sync({ userId: req.user.id }).catch(() => {});
    return back("connected");
  });
  return router;
}

module.exports = { DAYS_SINCE_KINDS, createOuraCallbackRouter, createRouter };
