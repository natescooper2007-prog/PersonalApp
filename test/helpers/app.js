// A test server with the whole app (every section, stubbed network and Claude), a
// cookie-keeping browser, an owner who can log in, and members joined from invites.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createApp } = require("../../server");
const { CHOOSABLE, FEATURES, sectionRouters } = require("../../core/features");
const { createUserStore } = require("../../core/user-store");
const { hashPassword } = require("../../core/auth");
const { createConnections } = require("../../core/connections");
const { PostingError } = require("../../core/job-posting");
const { createTestDatabase } = require("./pglite");

const SECRET = "app-test-secret-that-is-at-least-32-characters";
const KEY = crypto.randomBytes(32).toString("base64");
const PASSWORD = "correct horse battery";
const START = Date.parse("2026-12-18T15:00:00Z");
let passwordHash;

// No network and no Claude in these tests.
const STUBS = {
  school: { courseReviewer: null, syllabusExtractor: async () => [], pdfTextExtractor: async () => "text" },
  cooking: { categorizeNames: null, autoSyncMeals: false },
  work: { extractor: null, picker: null, postingFetcher: async () => { throw new PostingError("No network in tests."); } },
  dragonvale: { fetchImpl: async () => { throw new Error("No network in tests."); } },
  shopping: { parser: null },
  "plan-workouts": { autoSyncPlans: false },
  budget: { suggester: null }
};
const sections = sectionRouters().map((section) =>
  ({ ...section, createRouter: (deps) => section.createRouter({ ...STUBS[section.id], ...deps }) }));
// What a new account gets: each feature's defaultOn (and the base parts of those sections).
const DEFAULT_ON = FEATURES.filter((f) => f.system === "always" || (f.defaultOn && !f.parent) ||
  (f.parent && FEATURES.find((p) => p.id === f.parent).defaultOn && (f.base || f.defaultOn))).map((f) => f.id).sort();
const EVERYTHING = CHOOSABLE.map((f) => f.id);
// The owner gives someone every feature (bar: the first 3 sections).
async function giveEverything(ownerBrowser, user) {
  const given = await ownerBrowser.put(`/api/admin/users/${user.id}/features`, { features: EVERYTHING, nav: ["school", "workouts", "cooking"] });
  assert.equal(given.status, 200, given.text);
}

async function start(t, options = {}) {
  passwordHash ||= await hashPassword(PASSWORD);
  const database = await createTestDatabase();
  t.after(() => database.close());
  const connections = createConnections({ database, encryptionKey: KEY });
  const clock = { now: START };
  const app = createApp({
    database, sessionSecret: SECRET, secureCookies: false, sections: options.sections || sections, connections,
    now: () => clock.now, joinLimit: options.joinLimit ?? 500,
    ...(options.ouraService && { ouraService: options.ouraService(database) })
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const store = createUserStore(database);

  // A browser with its own cookie.
  function browser() {
    const jar = new Map();
    async function request(method, url, body, { rawType = null } = {}) {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
      if (method === "GET" || method === "HEAD") body = undefined;
      const response = await fetch(base + url, {
        method,
        redirect: "manual",
        headers: { ...(cookie && { cookie }), ...(body !== undefined && { "Content-Type": rawType || "application/json" }) },
        body: body === undefined ? undefined : rawType ? body : JSON.stringify(body)
      });
      for (const set of response.headers.getSetCookie()) {
        const [pair] = set.split(";");
        const name = pair.slice(0, pair.indexOf("="));
        const value = pair.slice(pair.indexOf("=") + 1);
        if (value) jar.set(name, value);
        else jar.delete(name);
      }
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      return { status: response.status, body: json, text };
    }
    return {
      request,
      get: (url) => request("GET", url),
      post: (url, body = {}) => request("POST", url, body),
      put: (url, body = {}) => request("PUT", url, body),
      patch: (url, body = {}) => request("PATCH", url, body),
      delete: (url) => request("DELETE", url),
      // A raw body (a CSV file).
      upload: (url, text, type = "text/csv") => request("POST", url, text, { rawType: type })
    };
  }

  async function owner(username = "ann") {
    const user = await store.createUser({ username, passwordHash, timeZone: "America/Toronto" });
    const b = browser();
    assert.equal((await b.post("/api/auth/login", { username, password: PASSWORD })).status, 200);
    return { ...b, id: String(user.id), username };
  }

  // A member, from an invite the owner makes.
  async function invited(ownerBrowser, username) {
    const made = await ownerBrowser.post("/api/admin/invites", { note: `for ${username}` });
    assert.equal(made.status, 201, made.text);
    const token = new URL(made.body.link).searchParams.get("token");
    const b = browser();
    const joined = await b.post("/api/auth/join", { token, username, password: PASSWORD, timeZone: "America/Vancouver" });
    assert.equal(joined.status, 201, joined.text);
    const { rows } = await database.query("SELECT id::text AS id FROM users WHERE username = $1", [username]);
    return { ...b, id: rows[0].id, username, token };
  }

  return { database, connections, clock, base, browser, owner, invited, store };
}


module.exports = { DEFAULT_ON, EVERYTHING, KEY, PASSWORD, START, giveEverything, sections, start };
