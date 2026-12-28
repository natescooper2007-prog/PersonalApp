const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../server");
const { hashPassword } = require("../core/auth");

const SECRET = "test-secret-that-is-at-least-32-characters-long";
const PASSWORD = "correct horse battery";
// 2026-12-17 23:30 in Toronto = 2026-12-18 04:30 UTC.
const FIXED_NOW = Date.parse("2026-12-18T04:30:00Z");

let passwordHashPromise;

async function memoryStore() {
  passwordHashPromise ||= hashPassword(PASSWORD);
  const user = {
    id: 1,
    username: "nate",
    password_hash: await passwordHashPromise,
    time_zone: "America/Toronto",
    role: "owner"
  };
  const sessions = new Map();
  const calls = { getSession: 0 };
  return {
    calls,
    sessions,
    async findUserByUsername(username) {
      return username === user.username ? user : null;
    },
    async createSession({ tokenHash, userId, expiresAt }) {
      sessions.set(tokenHash, { userId, expiresAt });
    },
    async getSession(tokenHash) {
      calls.getSession += 1;
      const session = sessions.get(tokenHash);
      if (!session || session.expiresAt <= new Date(FIXED_NOW)) return null;
      const { password_hash: _omit, ...rest } = user;
      return rest;
    },
    async deleteSession(tokenHash) {
      sessions.delete(tokenHash);
    }
  };
}

async function startServer(t, options = {}) {
  const store = options.store || await memoryStore();
  const app = createApp({
    database: null,
    store,
    sessionSecret: SECRET,
    secureCookies: false,
    now: () => FIXED_NOW,
    ...options
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (url, init = {}) => fetch(base + url, { redirect: "manual", ...init });
  return { store, request };
}

function login(request, username = "nate", password = PASSWORD) {
  return request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password })
  });
}

async function loggedInCookie(request) {
  const response = await login(request);
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie").split(";")[0];
}

test("logged-out visitors are sent to the login page", async (t) => {
  const { request } = await startServer(t);
  const home = await request("/");
  assert.equal(home.status, 303);
  assert.equal(home.headers.get("location"), "/login");
  const school = await request("/school");
  assert.equal(school.headers.get("location"), "/login?next=%2Fschool");
  assert.equal((await request("/api/session")).status, 401);
  assert.equal((await request("/api/school")).status, 401);
  const loginPage = await request("/login");
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /Log in/);
});

test("wrong credentials are rejected without a cookie", async (t) => {
  const { request } = await startServer(t);
  for (const [username, password] of [["nate", "wrong password!"], ["someone", PASSWORD]]) {
    const response = await login(request, username, password);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("set-cookie"), null);
  }
});

test("logging in sets a secure session cookie and unlocks pages and the API", async (t) => {
  const { request } = await startServer(t);
  const response = await login(request, "  NATE ", PASSWORD);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    user: { username: "nate", timeZone: "America/Toronto", role: "owner" }
  });
  const setCookie = response.headers.get("set-cookie");
  assert.match(setCookie, /^hub_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(";")[0];

  for (const page of ["/", "/school", "/workouts", "/cooking", "/more", "/triathlon", "/dragonvale", "/ideas", "/settings"]) {
    const pageResponse = await request(page, { headers: { cookie } });
    assert.equal(pageResponse.status, 200, page);
    assert.match(await pageResponse.text(), /data-nav/);
  }
  assert.equal((await request("/login", { headers: { cookie } })).headers.get("location"), "/");
});

test("'today' comes from the server in the user's time zone", async (t) => {
  const { request } = await startServer(t);
  const cookie = await loggedInCookie(request);
  const session = await (await request("/api/session", { headers: { cookie } })).json();
  // It's already Dec 18 in UTC, but still Dec 17 in Toronto.
  assert.deepEqual(session.today, {
    date: "2026-12-17",
    start: "2026-12-17T05:00:00.000Z",
    end: "2026-12-18T05:00:00.000Z"
  });
});

test("a tampered cookie is ignored", async (t) => {
  const { request } = await startServer(t);
  const cookie = await loggedInCookie(request);
  const tampered = cookie.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
  assert.equal((await request("/api/session", { headers: { cookie: tampered } })).status, 401);
});

test("logging out ends the session", async (t) => {
  const { request, store } = await startServer(t);
  const cookie = await loggedInCookie(request);
  const response = await request("/api/auth/logout", { method: "POST", headers: { cookie } });
  assert.equal(response.status, 204);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal(store.sessions.size, 0);
  assert.equal((await request("/api/session", { headers: { cookie } })).status, 401);
});

test("login attempts are rate limited", async (t) => {
  const { request } = await startServer(t);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await login(request, "nate", "wrong password!")).status, 401);
  }
  assert.equal((await login(request)).status, 429);
});

test("login refuses to run without a strong SESSION_SECRET", async (t) => {
  const { request } = await startServer(t, { sessionSecret: "short" });
  assert.equal((await login(request)).status, 503);
});

test("unknown routes are 404s", async (t) => {
  const { request } = await startServer(t);
  const cookie = await loggedInCookie(request);
  const api = await request("/api/nope", { headers: { cookie } });
  assert.equal(api.status, 404);
  assert.deepEqual(await api.json(), { error: "Not found." });
  assert.equal((await request("/nope", { headers: { cookie } })).status, 404);
});

test("PWA files are served publicly with the right types", async (t) => {
  const { request, store } = await startServer(t);
  const cookie = await loggedInCookie(request);

  const manifest = await request("/manifest.webmanifest");
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get("content-type"), /application\/manifest\+json/);
  const manifestJson = await manifest.json();
  assert.equal(manifestJson.display, "standalone");
  assert.equal(manifestJson.start_url, "/");
  for (const iconEntry of manifestJson.icons) {
    const iconResponse = await request(iconEntry.src);
    assert.equal(iconResponse.status, 200, iconEntry.src);
    assert.equal(iconResponse.headers.get("content-type"), "image/png");
  }

  const sw = await request("/sw.js");
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get("content-type"), /javascript/);
  assert.equal(sw.headers.get("cache-control"), "no-cache");
  const swSource = await sw.text();
  assert.ok(!swSource.includes("__BUILD_ID__"));
  assert.match(swSource, /const BUILD_ID = "[0-9a-f]{12}"/);

  const registry = await request("/js/section-registry.js");
  assert.match(await registry.text(), /"path": "\/school"/);

  // Static files never look up the session (no database query per asset).
  const before = store.calls.getSession;
  await request("/css/app.css", { headers: { cookie } });
  await request("/js/app.js", { headers: { cookie } });
  assert.equal(store.calls.getSession, before);
});

test("pages carry a strict Content-Security-Policy", async (t) => {
  const { request } = await startServer(t);
  const response = await request("/login");
  assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("secret-protected Gmail intake is available before login without looking up a session", async (t) => {
  const token = "test-webhook-secret-test-webhook-secret-test-webhook-secret-test-webhook-secret-";
  const { sha256 } = require("../core/connections");
  const database = {
    async query(sql, values = []) {
      // The token decides whose email it is (only its hash is stored).
      if (sql.includes("FROM user_connections c JOIN users u")) {
        return { rows: values[0] === sha256(token) ? [{ id: 1, time_zone: "America/Toronto", role: "owner" }] : [] };
      }
      // Features: no rows, so an owner has every feature (email intake included).
      if (sql.includes("FROM user_features") || sql.includes("FROM user_nav")) return { rows: [] };
      if (sql.includes("SELECT id, role, time_zone, claude_monthly_cap FROM users")) {
        return { rows: [{ id: 1, role: "owner", time_zone: "America/Toronto", claude_monthly_cap: null }] };
      }
      if (sql.includes("FROM app_settings")) return { rows: [] };
      if (sql.includes("INSERT INTO claude_usage")) return { rows: [{ calls: 1 }] };
      if (sql.includes("UPDATE user_connections")) return { rows: [] };
      if (sql.includes("INSERT INTO email_messages")) return { rows: [{ id: "1" }] };
      if (sql.includes("UPDATE email_messages SET status")) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };
  const { request, store } = await startServer(t, {
    database,
    emailExtractor: async () => []
  });
  const sessionLookups = store.calls.getSession;
  const response = await request("/api/school/email/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test-webhook-secret-test-webhook-secret-test-webhook-secret-test-webhook-secret-"
    },
    body: JSON.stringify({
      messageId: "gmail-message-1",
      sender: "professor@example.edu",
      subject: "No deadlines",
      receivedAt: "2026-12-17T15:00:00.000Z",
      text: "Hello"
    })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: true, status: "ignored", duplicate: false });
  assert.equal(store.calls.getSession, sessionLookups);
});

test("Garmin endpoints need a login and the old Strava webhook is gone", async (t) => {
  const garminService = {
    configured: true,
    async sync() { throw new Error("must not sync without a login"); },
    async getStatus() { throw new Error("must not read status without a login"); }
  };
  const { request } = await startServer(t, { garminService });

  for (const [method, url] of [
    ["GET", "/api/workouts/garmin/status"],
    ["POST", "/api/workouts/garmin/sync"],
    ["GET", "/api/workouts/strava/webhook?hub.mode=subscribe&hub.challenge=x&hub.verify_token=y"]
  ]) {
    const response = await request(url, { method });
    assert.equal(response.status, 401, `${method} ${url}`);
  }
});

test("Workouts sub-pages get the app shell and the registry marks them", async (t) => {
  const { request } = await startServer(t);
  for (const path of ["/workouts/log", "/workouts/log/12"]) {
    const response = await request(path);
    assert.equal(response.status, 303, path);
    assert.equal(response.headers.get("location"), `/login?next=${encodeURIComponent(path)}`);
  }
  assert.equal((await request("/school/anything")).status, 404);

  const registry = await (await request("/js/section-registry.js")).text();
  const features = JSON.parse(registry.slice(registry.indexOf("["), registry.indexOf(";\nexport const sections")));
  assert.equal(features.find((feature) => feature.id === "workouts").subpages, true);
  assert.equal(features.find((feature) => feature.id === "school").subpages, undefined);
  assert.deepEqual(features.find((feature) => feature.id === "workouts.manual").pages, ["/log"]);
  assert.match(registry, /export const sections = features\.filter/);
});
