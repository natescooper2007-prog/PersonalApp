// Google Calendar sign-in: /google/connect, /google/callback, /google/status, DELETE /google.
// Used by the School router, and by server.js at /api/school/google for anyone with a feature
// that uses Google Calendar (School's calendar or Cooking's Meal plan), so the registered
// redirect URI (GOOGLE_REDIRECT_URI, /api/school/google/callback) stays the same.
// With Meal plan on, the sign-in also asks for calendar.app.created (the app's own Meals
// calendar only). ?return=cooking|plan-workouts|settings comes back there instead of School.
const crypto = require("node:crypto");

const GOOGLE_STATE_COOKIE = "hub_google_oauth_state";
const GOOGLE_STATE_TTL_SECONDS = 10 * 60;
const APP_CALENDAR_FEATURES = ["cooking.mealplan", "plan-workouts.plan"];
const RETURNS = {
  "plan-workouts": { connected: "/plan-workouts?google=connected", denied: "/plan-workouts?google=denied", error: "/plan-workouts?google=error", config: "/plan-workouts?google=error" },
  school: { connected: "/school?calendar=connected", denied: "/school?calendar=denied", error: "/school?calendar=error", config: "/school?calendar=configuration-error" },
  cooking: { connected: "/cooking?google=connected", denied: "/cooking?google=denied", error: "/cooking?google=error", config: "/cooking?google=error" },
  settings: { connected: "/settings/connections?google=connected#google_calendar", denied: "/settings/connections?google=denied#google_calendar", error: "/settings/connections?google=error#google_calendar", config: "/settings/connections?google=error#google_calendar" }
};

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    cookies.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return cookies;
}

function stateMatches(queryState, cookieState) {
  if (typeof queryState !== "string" || typeof cookieState !== "string") return false;
  const query = Buffer.from(queryState);
  const cookie = Buffer.from(cookieState);
  return query.length === cookie.length && crypto.timingSafeEqual(query, cookie);
}

function googleStateCookie(value, secureCookies, maxAge) {
  return [
    `${GOOGLE_STATE_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/api/school/google",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    ...(secureCookies ? ["Secure"] : [])
  ].join("; ");
}

// Mounted by server.js at /api/school/google (the registered redirect URI).
function addGoogleRoutes(router, { googleCalendar, secureCookies, logger = console, prefix = "" }) {
  router.get(`${prefix}/connect`, async (req, res, next) => {
    try {
      const state = crypto.randomBytes(32).toString("base64url");
      const target = Object.hasOwn(RETURNS, req.query.return) ? req.query.return : "school";
      // Meal plan and planned workouts write to calendars the app creates (calendar.app.created).
      const on = req.features ? (await req.features()).on : new Set();
      const meals = APP_CALENDAR_FEATURES.some((id) => on.has(id));
      const url = googleCalendar.authorizationUrl(state, { meals });
      // The cookie holds the state and where to come back to ("<state>~<target>").
      res.setHeader("Set-Cookie", googleStateCookie(target === "school" ? state : `${state}~${target}`, secureCookies, GOOGLE_STATE_TTL_SECONDS));
      return res.redirect(302, url);
    } catch (error) {
      if (error.status) return res.status(error.status).type("text").send(error.message);
      return next(error);
    }
  });

  router.get(`${prefix}/callback`, async (req, res) => {
    const clearStateCookie = () => {
      res.setHeader("Set-Cookie", googleStateCookie("", secureCookies, 0));
    };
    const saved = decodeURIComponent(parseCookies(req.headers.cookie).get(GOOGLE_STATE_COOKIE) || "");
    const [stateCookie, target = "school"] = saved.split("~");
    const back = RETURNS[target] || RETURNS.school;
    if (!stateMatches(req.query.state, stateCookie)) {
      clearStateCookie();
      return res.status(400).type("text").send("Google authorization state check failed. Restart the connection.");
    }
    if (req.query.error) {
      clearStateCookie();
      return res.redirect(303, back.denied);
    }
    if (typeof req.query.code !== "string" || !req.query.code) {
      clearStateCookie();
      return res.status(400).type("text").send("Google did not return an authorization code.");
    }
    try {
      await googleCalendar.connectUser(req.user.id, req.query.code);
      clearStateCookie();
      return res.redirect(303, back.connected);
    } catch (error) {
      clearStateCookie();
      logger.error("Google Calendar authorization failed.", error.status || error.code || "unknown");
      return res.redirect(303, error.status === 503 || error.status === 400 ? back.config : back.error);
    }
  });

  router.get(`${prefix}/status`, async (req, res, next) => {
    try {
      res.json(await googleCalendar.getStatus(req.user.id));
    } catch (error) {
      next(error);
    }
  });

  router.delete(prefix || "/", async (req, res, next) => {
    try {
      await googleCalendar.disconnect(req.user.id);
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { addGoogleRoutes, parseCookies, stateMatches };
