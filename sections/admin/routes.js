// API for the Admin page, mounted at /api/admin. server.js lets owners only through
// (everyone else gets 404). Invites, accounts (disable, delete), Claude caps, and who
// gets which feature (core/features.js, core/feature-access.js).
const express = require("express");
const {
  adminDeleteUser,
  createInvite,
  findUser,
  listInvites,
  listUsers,
  revokeInvite,
  setDefaultCap,
  setDisabled,
  setUserCap
} = require("../../core/accounts");
const { capFor, defaultCap, usageFor } = require("../../core/claude-usage");
const { createRateLimiter } = require("../../core/rate-limit");
const {
  FeatureError, adminView, featureAccess, presetFeatures, restrictedIds, saveGrants, setRestricted
} = require("../../core/feature-access");
const { CHOOSABLE } = require("../../core/features");

const DAY = 24 * 60 * 60 * 1000;

function idParam(value) {
  if (!/^\d{1,18}$/.test(String(value))) throw Object.assign(new Error("Not found."), { status: 404 });
  return String(value);
}

// inviteLimit (tests): how many invites one owner can make per day.
function createRouter({ database, inviteLimit = 20, now = Date.now } = {}) {
  const router = express.Router();
  const invites = createRateLimiter({ max: inviteLimit, windowMs: DAY, now });
  const route = (handler) => async (req, res, next) => {
    try {
      if (!database) throw Object.assign(new Error("Database is unavailable."), { status: 503 });
      if (req.user?.role !== "owner") return res.status(404).json({ error: "Not found." });
      await handler(req, res);
    } catch (error) {
      if (error instanceof FeatureError) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  };

  async function payload(req) {
    const fallback = await defaultCap(database);
    const users = await listUsers(database);
    const usage = await Promise.all(users.map((user) => usageFor(database, user.id, { now: new Date(now()) })));
    const access = await Promise.all(users.map((user) => featureAccess(database, user)));
    const choosable = CHOOSABLE.map((feature) => feature.id);
    return {
      me: String(req.user.id),
      defaultCap: fallback,
      users: users.map((user, i) => ({
        id: user.id,
        username: user.username,
        role: user.role,
        timeZone: user.time_zone,
        createdAt: user.created_at,
        disabled: Boolean(user.disabled_at),
        cap: capFor(user, fallback),
        capCustom: user.claude_monthly_cap !== null,
        used: usage[i].used,
        lastSeenAt: user.last_seen_at || null,
        features: choosable.filter((id) => access[i].granted.has(id)).length,
        hiddenCount: choosable.filter((id) => access[i].hidden.has(id)).length
      })),
      invites: await listInvites(database, new Date(now()))
    };
  }

  router.get("/", route(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await payload(req));
  }));

  // The link is shown once; only its hash is stored.
  router.post("/invites", route(async (req, res) => {
    if (!invites.take(String(req.user.id))) {
      return res.status(429).json({ error: `That's ${inviteLimit} invites today. Try again tomorrow.` });
    }
    const { token, invite } = await createInvite(database, req.user.id, { note: req.body?.note }, new Date(now()));
    res.set("Cache-Control", "no-store");
    res.status(201).json({ invite, link: `${req.protocol}://${req.get("host")}/join?token=${token}`, ...(await payload(req)) });
  }));

  router.post("/invites/:id/revoke", route(async (req, res) => {
    await revokeInvite(database, idParam(req.params.id));
    res.json(await payload(req));
  }));

  router.post("/users/:id/disable", route(async (req, res) => {
    await setDisabled(database, req.user.id, idParam(req.params.id), true);
    res.json(await payload(req));
  }));

  router.post("/users/:id/enable", route(async (req, res) => {
    await setDisabled(database, req.user.id, idParam(req.params.id), false);
    res.json(await payload(req));
  }));

  // { confirm: their username } so a mis-tap can't delete anyone.
  router.post("/users/:id/delete", route(async (req, res) => {
    const id = idParam(req.params.id);
    const user = await findUser(database, id);
    if (req.body?.confirm !== user.username) {
      return res.status(400).json({ error: `Type ${user.username} to confirm.` });
    }
    await adminDeleteUser(database, req.user.id, id);
    res.json(await payload(req));
  }));

  // { cap: number } or { cap: null } for the default.
  router.put("/users/:id/cap", route(async (req, res) => {
    await setUserCap(database, idParam(req.params.id), req.body?.cap ?? null);
    res.json(await payload(req));
  }));

  // ---- Features for one person ----

  async function userFeatures(id) {
    const user = await findUser(database, id);
    return { user: { id: String(user.id), username: user.username, role: user.role }, ...(await adminView(database, user)) };
  }

  // { user, features (given), hidden (switched off by them), nav, canReorder, restricted }
  router.get("/users/:id/features", route(async (req, res) => {
    res.json(await userFeatures(idParam(req.params.id)));
  }));

  // { features: [ids], nav: [3 section ids], canReorder }. Applies on their next page load.
  router.put("/users/:id/features", route(async (req, res) => {
    const user = await findUser(database, idParam(req.params.id));
    await saveGrants(database, user, {
      features: req.body?.features,
      nav: req.body?.nav,
      canReorder: req.body?.canReorder
    });
    res.json(await userFeatures(user.id));
  }));

  // { preset: student | everything | none | copy, from (copy), current: [ids] } ->
  // { features }. Nothing is saved; restricted features stay as they are in "current".
  router.post("/users/:id/features/preset", route(async (req, res) => {
    await findUser(database, idParam(req.params.id));
    const source = req.body?.preset === "copy" ? await findUser(database, idParam(req.body?.from)) : null;
    const current = Array.isArray(req.body?.current) ? req.body.current.filter((id) => typeof id === "string") : [];
    res.json({ features: await presetFeatures(database, { preset: req.body?.preset, current, source }) });
  }));

  // Every feature with "only for selected users" and who has it.
  router.get("/features", route(async (req, res) => {
    const restricted = await restrictedIds(database);
    const users = await listUsers(database);
    const access = await Promise.all(users.map((user) => featureAccess(database, user)));
    res.json({
      features: CHOOSABLE.map((feature) => ({
        id: feature.id,
        restricted: restricted.has(feature.id),
        users: users.filter((_, i) => access[i].granted.has(feature.id)).map((user) => ({ id: user.id, username: user.username }))
      }))
    });
  }));

  // { restricted: true | false }
  router.put("/features/:id", route(async (req, res) => {
    await setRestricted(database, req.params.id, req.body?.restricted);
    res.json({ ok: true });
  }));

  router.put("/default-cap", route(async (req, res) => {
    await setDefaultCap(database, req.body?.cap);
    res.json(await payload(req));
  }));

  return router;
}

module.exports = { createRouter };
