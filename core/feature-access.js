// Who has which feature (core/features.js is the list). Tables from migration 030:
// user_features (granted by the owner in Admin; hidden by the person in Settings →
// Sections), user_nav (the 3 pinned sections) and feature_settings (restricted).
//
// Rules:
// - Home and Settings are always on; Admin is on for owners only.
// - granted NULL (no row) = owners have it, nobody else does. So a feature added to
//   the registry later is on for owners only until the owner gives it to someone.
// - A part needs its section; a base part is on exactly when its section is.
// - on = granted and not hidden (a hidden section hides its parts).
// - The bottom bar is the person's pinned sections that are on, filled up in registry
//   order: exactly 3 when they have 3 or more sections, otherwise all they have.
const {
  CHOOSABLE, FEATURES, NAV_SIZE, PINNABLE, SECTIONS, getFeature, partsOf
} = require("./features");

class FeatureError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "FeatureError";
    this.status = status;
  }
}

const CHOOSABLE_IDS = new Set(CHOOSABLE.map((feature) => feature.id));
const PINNABLE_IDS = new Set(PINNABLE.map((feature) => feature.id));

async function restrictedIds(database) {
  const { rows } = await database.query("SELECT feature_id FROM feature_settings WHERE restricted");
  return new Set(rows.map((row) => row.feature_id));
}

async function loadState(database, userId) {
  const [features, nav] = await Promise.all([
    database.query("SELECT feature_id, granted, hidden FROM user_features WHERE user_id = $1", [userId]),
    database.query("SELECT items, can_reorder FROM user_nav WHERE user_id = $1", [userId])
  ]);
  return {
    rows: new Map(features.rows.map((row) => [row.feature_id, { granted: row.granted, hidden: row.hidden }])),
    nav: nav.rows[0] ? { items: nav.rows[0].items || [], canReorder: Boolean(nav.rows[0].can_reorder) } : null
  };
}

// The bar: pinned sections that are on, then the rest of the sections that are on, in
// registry order, up to 3.
function fillNav(pinned, onSections) {
  const out = [];
  for (const id of pinned || []) if (onSections.includes(id) && !out.includes(id)) out.push(id);
  for (const id of onSections) if (out.length < NAV_SIZE && !out.includes(id)) out.push(id);
  return out.slice(0, NAV_SIZE);
}

// Pure: { role } + rows + nav -> { granted, hidden, on, nav, pinned, canReorder }.
function computeAccess(user, { rows = new Map(), nav = null } = {}) {
  const owner = user.role === "owner";
  const granted = new Set();
  const hidden = new Set();
  const on = new Set();
  const grantOf = (feature) => {
    if (feature.system) return feature.system === "always" || owner;
    if (feature.base) return granted.has(feature.parent);
    const row = rows.get(feature.id);
    const own = row && row.granted !== null && row.granted !== undefined ? row.granted : owner;
    return own && (!feature.parent || granted.has(feature.parent));
  };
  // Sections come before their parts in the registry, so one pass is enough.
  for (const feature of FEATURES) {
    if (grantOf(feature)) granted.add(feature.id);
  }
  for (const feature of FEATURES) {
    if (!granted.has(feature.id)) continue;
    const isHidden = !feature.system && !feature.base && Boolean(rows.get(feature.id)?.hidden);
    if (isHidden) hidden.add(feature.id);
    const parentOn = !feature.parent || on.has(feature.parent);
    if (!isHidden && parentOn) on.add(feature.id);
  }
  const onSections = PINNABLE.filter((feature) => on.has(feature.id)).map((feature) => feature.id);
  return {
    granted,
    hidden,
    on,
    nav: fillNav(nav?.items, onSections),
    pinned: nav?.items || [],
    canReorder: Boolean(nav?.canReorder)
  };
}

async function featureAccess(database, user) {
  if (!database) return computeAccess(user);
  return computeAccess(user, await loadState(database, user.id));
}

async function hasAnyFeature(database, user, ids) {
  const access = await featureAccess(database, user);
  return ids.some((id) => access.on.has(id));
}

// Keeps only the users (rows with id and role) who have one of these features on.
async function filterUsersWith(database, users, ids) {
  const out = [];
  for (const user of users) if (await hasAnyFeature(database, user, ids)) out.push(user);
  return out;
}

// ---- Choosing (Admin) ----

// Turns a list of ids into a valid set: known, choosable, and parts only with their
// section. Throws for anything unknown.
function cleanGrants(ids) {
  if (!Array.isArray(ids) || ids.length > CHOOSABLE.length * 2) throw new FeatureError("Pick features from the list.");
  const picked = new Set();
  for (const id of ids) {
    if (typeof id !== "string" || !CHOOSABLE_IDS.has(id)) throw new FeatureError("Pick features from the list.");
    picked.add(id);
  }
  for (const id of [...picked]) {
    const feature = getFeature(id);
    if (feature.parent && !picked.has(feature.parent)) {
      throw new FeatureError(`Turn on ${getFeature(feature.parent).title} to give ${feature.title}.`);
    }
  }
  return picked;
}

// Checks a bar against the sections that will be on: exactly 3 when there are 3 or
// more, else all of them; no repeats; only sections that are on.
function checkNav(items, onSections) {
  if (!Array.isArray(items)) throw new FeatureError("Pick the bottom bar.");
  const want = Math.min(NAV_SIZE, onSections.length);
  if (items.length !== want || new Set(items).size !== items.length) {
    throw new FeatureError(want === NAV_SIZE
      ? "Pick exactly 3 sections for the bottom bar."
      : `Pick all ${want} of their sections for the bottom bar.`);
  }
  for (const id of items) {
    if (typeof id !== "string" || !PINNABLE_IDS.has(id)) throw new FeatureError("Home and More are always in the bar; pick sections in between.");
    if (!onSections.includes(id)) throw new FeatureError(`${getFeature(id)?.title || "That section"} isn't on for this account.`);
  }
  return items;
}

const sectionsOf = (set) => PINNABLE.filter((feature) => set.has(feature.id)).map((feature) => feature.id);

// What Admin shows for one person.
async function adminView(database, user) {
  const state = await loadState(database, user.id);
  const access = computeAccess(user, state);
  const restricted = await restrictedIds(database);
  return {
    features: CHOOSABLE.map((feature) => feature.id).filter((id) => access.granted.has(id)),
    hidden: [...access.hidden],
    nav: access.nav,
    canReorder: access.canReorder,
    restricted: [...restricted]
  };
}

// Saves what the owner chose: { features, nav, canReorder }. Writes a row for every
// choosable feature (so later default changes don't move them) and keeps "hidden".
async function saveGrants(database, user, { features, nav, canReorder } = {}) {
  const picked = cleanGrants(features);
  const state = await loadState(database, user.id);
  // The bar is checked against what the person will see (granted and not hidden).
  const rows = new Map(CHOOSABLE.map((feature) => [feature.id, {
    granted: picked.has(feature.id),
    hidden: Boolean(state.rows.get(feature.id)?.hidden)
  }]));
  const preview = computeAccess(user, { rows, nav: null });
  const items = checkNav(nav === undefined ? fillNav(state.nav?.items, sectionsOf(preview.on)) : nav, sectionsOf(preview.on));
  const reorder = canReorder === undefined ? Boolean(state.nav?.canReorder) : canReorder === true;
  await withTransaction(database, async (client) => {
    for (const feature of CHOOSABLE) {
      await client.query(
        `INSERT INTO user_features (user_id, feature_id, granted) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, feature_id) DO UPDATE SET granted = EXCLUDED.granted, updated_at = NOW()`,
        [user.id, feature.id, picked.has(feature.id)]
      );
    }
    await client.query(
      `INSERT INTO user_nav (user_id, items, can_reorder) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET items = EXCLUDED.items, can_reorder = EXCLUDED.can_reorder, updated_at = NOW()`,
      [user.id, items, reorder]
    );
  });
  return adminView(database, user);
}

// A preset as a list of ids (nothing is saved). Restricted features are never added;
// the ones the person already has stay as they are.
async function presetFeatures(database, { preset, current = [], source = null }) {
  const restricted = await restrictedIds(database);
  const keep = current.filter((id) => restricted.has(id) && CHOOSABLE_IDS.has(id));
  const withParts = (sectionIds) => CHOOSABLE.filter((feature) =>
    sectionIds.includes(feature.parent || feature.id)).map((feature) => feature.id);
  let ids;
  if (preset === "student") ids = withParts(["school", "workouts", "ideas"]);
  else if (preset === "everything") ids = CHOOSABLE.map((feature) => feature.id);
  else if (preset === "none") ids = [];
  else if (preset === "copy") {
    if (!source) throw new FeatureError("Pick an account to copy from.");
    ids = (await adminView(database, source)).features;
  } else throw new FeatureError("Unknown preset.");
  const out = new Set([...ids.filter((id) => !restricted.has(id)), ...keep]);
  // A kept restricted part still needs its section.
  for (const id of [...out]) {
    const parent = getFeature(id).parent;
    if (parent && !out.has(parent)) out.delete(id);
  }
  return CHOOSABLE.map((feature) => feature.id).filter((id) => out.has(id));
}

// New accounts from an invite: each feature's defaultOn, never a restricted one.
async function grantDefaults(client, userId) {
  const restricted = await restrictedIds(client);
  for (const feature of CHOOSABLE) {
    const parentOn = !feature.parent || (getFeature(feature.parent).defaultOn && !restricted.has(feature.parent));
    await client.query(
      "INSERT INTO user_features (user_id, feature_id, granted) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [userId, feature.id, Boolean(feature.defaultOn) && !restricted.has(feature.id) && parentOn]
    );
  }
}

async function setRestricted(database, featureId, restricted) {
  if (!CHOOSABLE_IDS.has(featureId)) throw new FeatureError("Unknown feature.", 404);
  if (typeof restricted !== "boolean") throw new FeatureError("Say on or off.");
  await database.query(
    `INSERT INTO feature_settings (feature_id, restricted) VALUES ($1, $2)
     ON CONFLICT (feature_id) DO UPDATE SET restricted = EXCLUDED.restricted, updated_at = NOW()`,
    [featureId, restricted]
  );
}

// ---- The person themselves (Settings → Sections) ----

// What they can switch: every granted choosable feature, with on/off.
async function ownView(database, user) {
  const state = await loadState(database, user.id);
  const access = computeAccess(user, state);
  return {
    features: CHOOSABLE.filter((feature) => access.granted.has(feature.id)).map((feature) => ({
      id: feature.id, on: !access.hidden.has(feature.id)
    })),
    nav: access.nav,
    canReorder: access.canReorder
  };
}

// { hidden: [ids] }: only features they were given; never turns anything on that wasn't.
async function saveHidden(database, user, hiddenIds) {
  if (!Array.isArray(hiddenIds)) throw new FeatureError("Pick features from the list.");
  const access = await featureAccess(database, user);
  const hide = new Set();
  for (const id of hiddenIds) {
    if (typeof id !== "string" || !CHOOSABLE_IDS.has(id)) throw new FeatureError("Pick features from the list.");
    if (!access.granted.has(id)) throw new FeatureError("That feature isn't on your account. Ask the owner.", 403);
    hide.add(id);
  }
  await withTransaction(database, async (client) => {
    for (const feature of CHOOSABLE) {
      if (!access.granted.has(feature.id)) continue;
      await client.query(
        `INSERT INTO user_features (user_id, feature_id, hidden) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, feature_id) DO UPDATE SET hidden = EXCLUDED.hidden, updated_at = NOW()`,
        [user.id, feature.id, hide.has(feature.id)]
      );
    }
  });
  return ownView(database, user);
}

// Their own bar, only if Admin allows it: 3 (or all, under 3) of their sections that are on.
async function saveOwnNav(database, user, items) {
  const state = await loadState(database, user.id);
  const access = computeAccess(user, state);
  if (!access.canReorder) throw new FeatureError("Only the owner can change your bottom bar.", 403);
  checkNav(items, sectionsOf(access.on));
  await database.query(
    `INSERT INTO user_nav (user_id, items, can_reorder) VALUES ($1, $2, TRUE)
     ON CONFLICT (user_id) DO UPDATE SET items = EXCLUDED.items, updated_at = NOW()`,
    [user.id, items]
  );
  return ownView(database, user);
}

async function withTransaction(database, fn) {
  if (typeof database.connect !== "function") return fn(database);
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release?.();
  }
}

module.exports = {
  FeatureError,
  adminView,
  checkNav,
  cleanGrants,
  computeAccess,
  featureAccess,
  fillNav,
  filterUsersWith,
  grantDefaults,
  hasAnyFeature,
  ownView,
  presetFeatures,
  restrictedIds,
  saveGrants,
  saveHidden,
  saveOwnNav,
  sectionsOf,
  setRestricted,
  SECTIONS
};
