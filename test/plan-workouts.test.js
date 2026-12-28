// Plan Workouts and Oura: the feature gate, the shared manual workouts, Oura's OAuth flow
// (PKCE, encrypted tokens, single-use refresh tokens, Reconnect Oura), the sync
// (de-duplication, deletions, 403 = membership) and that Oura data never reaches Claude.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { KEY, giveEverything, start } = require("./helpers/app");
const { FEATURES, featuresUsingClaude } = require("../core/features");
const { FEATURES: CLAUDE_COUNTERS } = require("../core/claude-usage");
const { createOuraClient, createOuraTokens, normalizeWorkout, typeKeyFor } = require("../core/oura");
const { createOuraService } = require("../core/oura-sync");

const ROOT = path.join(__dirname, "..");

// A stand-in for Oura's token endpoint and workout API. Refresh tokens work once, like Oura's.
function fakeOura() {
  const state = {
    workouts: [],
    pageSize: 2,
    calls: [],
    validRefresh: new Set(),
    usedRefresh: [],
    issued: 0,
    accessTokens: new Set(),
    challenge: null,
    failNext: null, // { status } for the next workout request
    refreshFails: false
  };
  function issue() {
    state.issued += 1;
    const pair = { access_token: `access-${state.issued}`, refresh_token: `refresh-${state.issued}`, expires_in: 86400, token_type: "bearer" };
    state.validRefresh.add(pair.refresh_token);
    state.accessTokens.add(pair.access_token);
    return pair;
  }
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  async function fetchImpl(url, options = {}) {
    const target = new URL(url);
    state.calls.push({ host: target.host, path: target.pathname, ua: options.headers?.["User-Agent"] });
    assert.ok(options.headers?.["User-Agent"], "every Oura request has a User-Agent");
    if (target.href === "https://api.ouraring.com/oauth/token") {
      assert.equal(options.headers.Authorization, `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`);
      const form = new URLSearchParams(options.body);
      if (form.get("grant_type") === "authorization_code") {
        if (form.get("code") !== "good-code") return json(400, { error: "invalid_grant" });
        const challenge = crypto.createHash("sha256").update(form.get("code_verifier")).digest("base64url");
        assert.equal(challenge, state.challenge, "PKCE verifier matches the challenge");
        assert.equal(form.get("redirect_uri"), "http://localhost/api/oura/callback");
        return json(200, issue());
      }
      if (form.get("grant_type") === "refresh_token") {
        const token = form.get("refresh_token");
        state.usedRefresh.push(token);
        if (state.refreshFails || !state.validRefresh.has(token)) return json(400, { error: "invalid_grant" });
        state.validRefresh.delete(token);
        return json(200, issue());
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    assert.equal(target.pathname, "/v2/usercollection/workout");
    const token = String(options.headers.Authorization || "").replace(/^Bearer /, "");
    if (state.failNext) {
      const { status } = state.failNext;
      state.failNext = null;
      return json(status, { status, title: "error" });
    }
    if (!state.accessTokens.has(token)) return json(401, { status: 401, title: "Invalid Access Token" });
    const startDate = target.searchParams.get("start_date");
    const endDate = target.searchParams.get("end_date");
    const inRange = state.workouts.filter((w) => w.day >= startDate && w.day <= endDate);
    const offset = Number(target.searchParams.get("next_token") || 0);
    const page = inRange.slice(offset, offset + state.pageSize);
    const next = offset + state.pageSize < inRange.length ? String(offset + state.pageSize) : null;
    return json(200, { data: page, next_token: next });
  }
  return { state, fetchImpl };
}

function workout(id, day, activity, extra = {}) {
  return {
    id, activity, day,
    start_datetime: `${day}T07:00:00.000-05:00`,
    end_datetime: `${day}T07:45:30.000-05:00`,
    intensity: "moderate", source: "autodetected", calories: 412.5, distance: 8200, label: null,
    ...extra
  };
}

async function setup(t) {
  const oura = fakeOura();
  let service;
  const app = await start(t, {
    ouraService: (database) => {
      const client = createOuraClient({
        clientId: "client-id", clientSecret: "client-secret",
        redirectUri: "http://localhost/api/oura/callback", fetchImpl: oura.fetchImpl
      });
      const tokens = createOuraTokens({ database, client, tokenEncryptionKey: KEY, now: () => app.clock.now });
      service = createOuraService({ database, client, tokens, now: () => app.clock.now });
      return service;
    }
  });
  return { ...app, oura, service: () => service };
}

test("Oura activity names map to Garmin's type keys and categories; malformed workouts are skipped, never guessed", () => {
  assert.deepEqual(typeKeyFor("running"), { typeKey: "running", matched: true });
  assert.equal(typeKeyFor("walking").typeKey, "walking");
  assert.equal(typeKeyFor("strengthTraining").typeKey, "strength_training");
  assert.equal(typeKeyFor("cycling").typeKey, "cycling");
  assert.equal(typeKeyFor("yoga").typeKey, "yoga");
  assert.equal(typeKeyFor("skipping").typeKey, "other", "skipping isn't skiing");
  assert.deepEqual(typeKeyFor("tennis"), { typeKey: "other", matched: false });

  const row = normalizeWorkout(workout("w1", "2026-12-17", "running"));
  assert.equal(row.category, "run");
  assert.equal(row.durationSeconds, 45 * 60 + 30);
  assert.equal(row.startTimeLocal, "2026-12-17T07:00:00", "wall clock where it happened");
  assert.equal(row.startTime, "2026-12-17T12:00:00.000Z");
  assert.equal(row.localDate, "2026-12-17");
  assert.equal(normalizeWorkout(workout("w2", "2026-12-17", "running", { intensity: "extreme", source: "new_source" })).intensity, null,
    "a value the spec doesn't list is stored as unknown, not guessed");
  assert.equal(normalizeWorkout({ ...workout("w3", "2026-12-17", "running"), end_datetime: "nope" }), null);
  assert.equal(normalizeWorkout({ ...workout("", "2026-12-17", "running") }), null);
});

test("Oura never reaches Claude: no Claude code is loaded, no counter, no Claude host is called", () => {
  const loaded = JSON.parse(execFileSync(process.execPath, ["-e", `
    require("./core/oura-sync"); require("./sections/plan-workouts/routes");
    console.log(JSON.stringify(Object.keys(require.cache)));`], { cwd: ROOT, encoding: "utf8" }));
  assert.deepEqual(loaded.filter((file) => /anthropic|claude|course-review|grocery-categorize|job-extract|resume-pick|syllabus/i.test(file)), []);
  for (const feature of FEATURES.filter((f) => f.id === "plan-workouts" || f.parent === "plan-workouts")) {
    assert.deepEqual(feature.claude || [], [], `${feature.id} has no Claude counter`);
  }
  for (const counter of Object.keys(CLAUDE_COUNTERS)) {
    assert.ok(!featuresUsingClaude(counter).some((id) => id.startsWith("plan-workouts")), counter);
  }
});

test("Plan Workouts is its own feature: owners have it, members only when given; Oura needs its part", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  const sam = await app.invited(ann, "sam");
  assert.equal((await ann.get("/api/plan-workouts")).status, 200);
  assert.equal((await ann.get("/plan-workouts")).status, 200);
  for (const url of ["/api/plan-workouts", "/api/plan-workouts/calendar", "/api/plan-workouts/oura/status", "/api/oura/callback", "/plan-workouts", "/plan-workouts/log"]) {
    assert.equal((await sam.get(url)).status, 404, url);
  }

  // Plan Workouts without Oura: the calendar works, Oura answers 404, and no Oura card.
  const ids = ["plan-workouts"];
  assert.equal((await ann.put(`/api/admin/users/${sam.id}/features`, { features: ids, nav: ["plan-workouts"] })).status, 200);
  const overview = await sam.get("/api/plan-workouts");
  assert.equal(overview.status, 200);
  assert.equal(overview.body.oura, null);
  assert.deepEqual(Object.keys(overview.body.daysSince), ["run", "ride", "swim", "strength", "stretch", "other"]);
  assert.equal((await sam.get("/api/plan-workouts/oura/status")).status, 404);
  assert.equal((await sam.get("/api/oura/callback?code=x&state=y")).status, 404);
  assert.equal((await sam.get("/api/workouts")).status, 404, "Workouts is a different feature");
  assert.ok(!("oura" in (await sam.get("/api/settings/connections")).body.connections));
});

test("manual workouts are shared with Workouts; Oura shows only in Plan Workouts, Garmin only in Workouts", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  const made = await ann.post("/api/plan-workouts/manual", {
    typeKey: "running", title: "Easy run", date: "2026-12-16", startTime: "07:30", durationSeconds: 1800, distanceMeters: 5000
  });
  assert.equal(made.status, 201, made.text);
  await app.database.query(
    `INSERT INTO oura_workouts (user_id, oura_id, activity, type_key, category, start_time, end_time, start_time_local, local_date, duration_seconds, intensity, source)
     VALUES ($1, 'o-1', 'yoga', 'yoga', 'stretch', '2026-12-16T23:00:00Z', '2026-12-16T23:30:00Z', '2026-12-16T18:00:00', '2026-12-16', 1800, 'easy', 'manual')`,
    [ann.id]
  );
  await app.database.query(
    `INSERT INTO garmin_activities (user_id, garmin_activity_id, type_key, category, name, start_time, start_time_local, local_date, duration_seconds)
     VALUES ($1, 99, 'cycling', 'ride', 'Garmin ride', '2026-12-16T20:00:00Z', '2026-12-16T15:00:00', '2026-12-16', 3600)`,
    [ann.id]
  );
  const plan = (await ann.get("/api/plan-workouts/calendar?month=2026-12")).body;
  const workouts = (await ann.get("/api/workouts/calendar?month=2026-12")).body;
  const sources = (data) => data.days["2026-12-16"].entries.map((entry) => entry.source).sort();
  assert.deepEqual(sources(plan), ["manual", "oura"]);
  assert.deepEqual(sources(workouts), ["garmin", "manual"]);
  assert.deepEqual(plan.days["2026-12-16"].categories, ["stretch", "run"]);
  assert.equal(plan.summary.workouts, 2);

  // Edited in Plan Workouts, seen in Workouts; deleted from either.
  const id = made.body.id;
  assert.equal((await ann.patch(`/api/plan-workouts/manual/${id}`, {
    typeKey: "running", title: "Tempo run", date: "2026-12-16", startTime: "07:30", durationSeconds: 1800
  })).status, 200);
  assert.equal((await ann.get(`/api/workouts/manual/${id}`)).body.workout.title, "Tempo run");
  const since = (await ann.get("/api/plan-workouts")).body.daysSince;
  assert.equal(since.run.lastDate, "2026-12-16");
  assert.equal(since.stretch.lastDate, "2026-12-16");
  assert.equal(since.ride.lastDate, null, "Garmin doesn't count in Plan Workouts");
  assert.equal((await ann.delete(`/api/workouts/manual/${id}`)).status, 204);
  assert.equal((await ann.get(`/api/plan-workouts/manual/${id}`)).status, 404);
});

test("connecting Oura: PKCE and state, workout scope only, tokens stored encrypted; a bad state is refused", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  // A raw request, to read the redirect and the flow cookie.
  const raw = await fetch(`${app.base}/api/plan-workouts/oura/connect`, {
    redirect: "manual",
    headers: { cookie: await sessionCookie(app, ann) }
  });
  const location = new URL(raw.headers.get("location"));
  assert.equal(location.origin + location.pathname, "https://cloud.ouraring.com/oauth/authorize");
  assert.equal(location.searchParams.get("scope"), "workout");
  assert.equal(location.searchParams.get("response_type"), "code");
  assert.equal(location.searchParams.get("code_challenge_method"), "S256");
  app.oura.state.challenge = location.searchParams.get("code_challenge");
  const flowCookie = raw.headers.getSetCookie().find((c) => c.startsWith("hub_oura_oauth="));
  assert.match(flowCookie, /Path=\/api\/oura; HttpOnly; SameSite=Lax/);
  const cookie = `${await sessionCookie(app, ann)}; ${flowCookie.split(";")[0]}`;

  const wrongState = await fetch(`${app.base}/api/oura/callback?code=good-code&state=nope`, { redirect: "manual", headers: { cookie } });
  assert.equal(wrongState.headers.get("location"), "/settings/connections?oura=state#oura");
  assert.equal((await app.database.query("SELECT 1 FROM oauth_connections WHERE provider = 'oura'")).rows.length, 0);

  const state = location.searchParams.get("state");
  const done = await fetch(`${app.base}/api/oura/callback?code=good-code&state=${state}`, { redirect: "manual", headers: { cookie } });
  assert.equal(done.headers.get("location"), "/settings/connections?oura=connected#oura");
  const { rows } = await app.database.query("SELECT * FROM oauth_connections WHERE provider = 'oura'");
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].scopes, ["workout"]);
  assert.ok(!JSON.stringify(rows[0]).includes("access-1") && !JSON.stringify(rows[0]).includes("refresh-1"), "tokens are encrypted");
  const status = (await ann.get("/api/settings/connections")).body.connections.oura;
  assert.equal(status.connected, true);
  assert.ok(!JSON.stringify(status).includes("access-") && !JSON.stringify(status).includes("refresh-"), "no token reaches the browser");
  assert.ok(app.oura.state.calls.every((call) => call.host.endsWith("ouraring.com")));
});

async function sessionCookie(app, browser) {
  // The harness browser keeps its cookies private; log in again in a raw request instead.
  const response = await fetch(`${app.base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: browser.username, password: "correct horse battery" })
  });
  return response.headers.getSetCookie()[0].split(";")[0];
}

// Saves a token pair for someone directly (as if they'd connected), expiring at expiresIn.
async function connected(app, userId, expiresIn = 86400) {
  const tokens = createOuraTokens({
    database: app.database,
    client: app.service().client,
    tokenEncryptionKey: KEY,
    now: () => app.clock.now
  });
  const pair = { access_token: `access-${++app.oura.state.issued}`, refresh_token: `refresh-${app.oura.state.issued}`, expires_in: expiresIn };
  app.oura.state.validRefresh.add(pair.refresh_token);
  app.oura.state.accessTokens.add(pair.access_token);
  await tokens.save(userId, pair);
  return tokens;
}

test("sync: one year back first, every page, de-duplicated by Oura's id, deletions in the window, Other names listed", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  await connected(app, ann.id);
  app.oura.state.workouts = [
    workout("a", "2026-12-17", "running"),
    workout("b", "2026-12-16", "strengthTraining"),
    workout("a", "2026-12-17", "running"), // sent twice
    workout("c", "2026-12-15", "tennis"),
    workout("old", "2026-01-02", "cycling"),
    workout("too-old", "2025-12-01", "cycling")
  ];
  const first = await ann.post("/api/plan-workouts/oura/sync");
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.startDate, "2025-12-18");
  assert.equal(first.body.added, 4);
  const count = async () => Number((await app.database.query("SELECT COUNT(*) AS n FROM oura_workouts WHERE user_id = $1", [ann.id])).rows[0].n);
  assert.equal(await count(), 4);
  assert.deepEqual(first.body.status.unmapped, ["tennis"]);
  assert.ok(first.body.status.lastSyncedAt);

  // Again: nothing new, nothing doubled. A workout deleted in Oura goes; one edited changes.
  app.clock.now += 60 * 60 * 1000;
  app.oura.state.workouts = app.oura.state.workouts.filter((w) => w.id !== "b").map((w) => w.id === "c" ? { ...w, activity: "pilates" } : w);
  const second = await ann.post("/api/plan-workouts/oura/sync");
  assert.equal(second.body.startDate, "2026-12-15", "later syncs start 3 days before the last one");
  assert.equal(second.body.added, 0);
  assert.equal(second.body.removed, 1);
  assert.equal(await count(), 3);
  assert.deepEqual(second.body.status.unmapped, []);
  const pilates = (await app.database.query("SELECT category FROM oura_workouts WHERE oura_id = 'c'")).rows[0];
  assert.equal(pilates.category, "stretch");
  assert.ok((await app.database.query("SELECT 1 FROM oura_workouts WHERE oura_id = 'old'")).rows.length, "outside the window: kept");
});

test("token refresh: an expiring token is refreshed once and the new single-use pair saved; two at once never reuse a refresh token", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  const tokens = await connected(app, ann.id, 30); // expires in 30 s: refresh first
  app.oura.state.workouts = [workout("a", "2026-12-17", "running")];
  assert.equal((await ann.post("/api/plan-workouts/oura/sync")).status, 200);
  assert.deepEqual(app.oura.state.usedRefresh, ["refresh-1"]);

  // Two forced refreshes at the same moment: the row lock makes the second use the new token.
  const [one, two] = await Promise.all([tokens.accessToken(ann.id, { force: true }), tokens.accessToken(ann.id, { force: true })]);
  assert.notEqual(one, two);
  assert.deepEqual(app.oura.state.usedRefresh, ["refresh-1", "refresh-2", "refresh-3"], "each refresh token used exactly once");

  // A 401 from the API refreshes once and retries.
  app.oura.state.failNext = { status: 401 };
  const retried = await ann.post("/api/plan-workouts/oura/sync");
  assert.equal(retried.status, 200, retried.text);
  assert.equal(app.oura.state.usedRefresh.length, 4);
});

test("reconnect: a refused refresh shows Reconnect Oura (card, page, Get started) until Oura is connected again", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  await connected(app, ann.id, 30);
  app.oura.state.refreshFails = true;
  const failed = await ann.post("/api/plan-workouts/oura/sync");
  assert.equal(failed.status, 401);
  assert.equal(failed.body.code, "reconnect");
  assert.match(failed.body.error, /Reconnect Oura/);
  const overview = (await ann.get("/api/plan-workouts")).body.oura;
  assert.equal(overview.reconnect, true);
  assert.match(overview.message, /Reconnect Oura/);
  assert.equal((await ann.get("/api/settings/connections")).body.connections.oura.reconnect, true);
  assert.ok((await ann.get("/api/settings/setup")).body.items.some((item) => item.kind === "oura"));

  // Connecting again clears it.
  app.oura.state.refreshFails = false;
  app.oura.state.challenge = crypto.createHash("sha256").update("verifier").digest("base64url");
  await app.service().connect(ann.id, "good-code", "verifier");
  const fresh = (await ann.get("/api/plan-workouts")).body.oura;
  assert.equal(fresh.reconnect, false);
  assert.equal(fresh.error, null);
});

test("403 from Oura: Oura Membership required, shown clearly; stored workouts stay", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  await connected(app, ann.id);
  app.oura.state.workouts = [workout("a", "2026-12-17", "running")];
  assert.equal((await ann.post("/api/plan-workouts/oura/sync")).status, 200);
  app.oura.state.failNext = { status: 403 };
  const refused = await ann.post("/api/plan-workouts/oura/sync");
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "membership");
  assert.match(refused.body.error, /^Oura Membership required/);
  const status = (await ann.get("/api/plan-workouts")).body.oura;
  assert.equal(status.error, "membership");
  assert.match(status.message, /Oura Membership required/);
  assert.equal(status.reconnect, false);
  assert.equal((await ann.get("/api/plan-workouts/calendar?month=2026-12")).body.summary.workouts, 1, "workouts kept");
});

test("the hourly sync runs only for people with Oura connected and the Oura part on", async (t) => {
  const app = await setup(t);
  const ann = await app.owner();
  const sam = await app.invited(ann, "sam");
  await connected(app, ann.id);
  await connected(app, sam.id);
  assert.deepEqual((await app.service().usersWithOura()).map((user) => user.id), [ann.id]);
  await giveEverything(ann, sam);
  assert.deepEqual((await app.service().usersWithOura()).map((user) => user.id), [ann.id, sam.id]);
});
