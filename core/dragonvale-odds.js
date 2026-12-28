// DragonVale breeding odds: what a pair of parents can hatch, the chance of the
// one you want, and pairs ranked best first. Pure functions over the shared wiki
// facts ("world", see core/dragonvale-breeding.js) plus world.odds.
//
// Which dragons a pair can hatch follows the wiki's own Breeding Sandbox
// (Module:BreedingSandbox on dragonvale.fandom.com): the breeding pool is both
// parents' (breeding) elements, plus "Rift" when a parent is a Rift dragon; then
// each dragon's hint rules, availability and cave; either parent can also hatch.
// Not checked (no data, or set in your park): dragon exceptions, time of day and
// weather; those dragons are kept and their outcome carries a note.
//
// The chance model is the wiki's (Breeding Rules: "The number of resulting dragons
// from a breeding pair does not affect the chances of breeding a dragon. Chances
// are determined by breeding odds, not by number of results."): a dragon's chance
// is its own breeding odds from Data:BreedingOdds.json (by how many you own), or
// its cloning odds when a parent is a copy of it. Estimates, never exact: parent
// level (level 11+ is better, the wiki gives no numbers) and the Epic Breeding
// Island aren't counted, and primaries / hybrids have no odds (the rest of the time).

const RIFT = "Rift";
const OPPOSITE = new Map([
  ["Plant", "Metal"], ["Metal", "Plant"], ["Fire", "Cold"], ["Cold", "Fire"], ["Earth", "Air"], ["Air", "Earth"],
  ["Lightning", "Water"], ["Water", "Lightning"], ["Light", "Dark"], ["Dark", "Light"]
]);
const CAVES = { Normal: "Normal", Rift: "Rift", Coop: "Coop" };

// Traits (the ten primary elements). dv_dragons.traits: { Available: "All" },
// { Available: [..] }, { Default: "Water" } = only that one, null = none.
const TRAITS = ["Plant", "Fire", "Earth", "Cold", "Lightning", "Water", "Air", "Metal", "Light", "Dark"];
function possibleTraits(dragon) {
  const traits = dragon?.traits;
  if (!traits || typeof traits !== "object") return [];
  if (traits.Available === "All") return [...TRAITS];
  if (Array.isArray(traits.Available)) return TRAITS.filter((trait) => traits.Available.includes(trait));
  if (typeof traits.Default === "string" && TRAITS.includes(traits.Default)) return [traits.Default];
  return [];
}
const canHaveTrait = (dragon, trait) => !trait || possibleTraits(dragon).includes(trait);

const has = (dragon, element) => dragon.elements.includes(element);
const isRiftDragon = (dragon) => has(dragon, RIFT);
const isPrimary = (dragon) => dragon.rarity === "Primary" || (dragon.tags || []).some((tag) => tag === "RiftPrimary" || tag === "GhostlyPrimary");
const isEpic = (dragon) => dragon.rarity === "Epic";
const isGalaxy = (dragon) => dragon.rarity === "Galaxy";
const cannotParent = (dragon) => ["Gemstone", "Legendary", "Mythic"].includes(dragon.rarity);
const cannotHatch = (dragon) => ["Legendary", "Mythic"].includes(dragon.rarity);
const baseElements = (dragon) => dragon.elements.filter((element) => element !== RIFT);
// Opposite dragons: two elements that are each other's opposite (Dodo, Blue Fire…).
const isOppositeDragon = (dragon) => baseElements(dragon).some((element) => baseElements(dragon).includes(OPPOSITE.get(element)));

// Both parents' elements; an epic adds its latent (breeding) elements.
function poolOf(a, b) {
  const pool = new Set();
  for (const parent of [a, b]) {
    for (const element of parent.breeding_elements?.length ? parent.breeding_elements : parent.elements) if (element) pool.add(element);
  }
  if (isRiftDragon(a) || isRiftDragon(b)) pool.add(RIFT);
  return pool;
}

// Can these two breed at all? (Two primaries of opposite elements can't; gemstone,
// legendary and mythic dragons don't breed.)
function canBreed(a, b) {
  if (cannotParent(a) || cannotParent(b)) return false;
  if (isPrimary(a) && isPrimary(b) && baseElements(a).some((element) => baseElements(b).includes(OPPOSITE.get(element)))) return false;
  return true;
}

// The cave a target has to be bred in.
function caveFor(dragon, hint) {
  if (hint?.required_cave === "Rift") return CAVES.Rift;
  if (hint?.required_cave === "Any") return CAVES.Normal;
  if (isRiftDragon(dragon)) return CAVES.Rift;
  if (isGalaxy(dragon)) return CAVES.Coop;
  return CAVES.Normal;
}

function caveAllows(dragon, hint, parents, cave) {
  const cloning = parents.every((parent) => parent.dragon.id === dragon.id);
  if (cloning && hint?.required_clone_cave) return hint.required_clone_cave === "Any" || (hint.required_clone_cave === "Cooperative" ? cave === CAVES.Coop : hint.required_clone_cave === cave);
  if (hint?.required_cave) return hint.required_cave === "Any" || hint.required_cave === cave;
  if (isRiftDragon(dragon)) return cave === CAVES.Rift;
  if (isGalaxy(dragon)) return cave === CAVES.Coop;
  return true;
}

// Trait rules (core/dragonvale-rift.js has the same rules for the Rift page):
// RequiredDragonTraits pair with RequiredDragons in order; RequiredTraits = at least
// one parent has it. A parent's trait is null when it has none or isn't known.
function traitsFit(hint, parents) {
  if (hint.required_dragon_traits.length && hint.required_dragons.length === 2) {
    const [a, b] = parents;
    const slot = (parent, index) => parent.dragon.name === hint.required_dragons[index] &&
      (!hint.required_dragon_traits[index] || parent.trait === hint.required_dragon_traits[index]);
    if (!((slot(a, 0) && slot(b, 1)) || (slot(a, 1) && slot(b, 0)))) return false;
  }
  for (const trait of hint.required_traits) if (!parents.some((parent) => parent.trait === trait)) return false;
  return true;
}

// Is `dragon` a possible result of `parents` ([{ dragon, trait }, …]) in `cave`?
// Parents themselves are handled by parentResult. -> { ok, notes: [] }
function hatchable(dragon, hint, parents, pool, cave, available) {
  const no = { ok: false, notes: [] };
  if (!hint || dragon.in_wiki === false || cannotHatch(dragon) || hint.is_evolution) return no;
  if (hint.required_artifacts.length) return no;
  if (!available(dragon)) return no;
  const [a, b] = parents.map((parent) => parent.dragon);
  const requiresTrait = hint.required_traits.length > 0 || hint.required_dragon_traits.length > 0;
  const named = hint.required_dragons.length > 0;
  const pureAny = hint.any_pair && !named;
  if (!pureAny) {
    // Primaries only come from a parent (parent rule).
    if (isPrimary(dragon)) return no;
    // Elements: all in the pool, unless the hint names parents or elements (epics always pass).
    if (!isEpic(dragon) && !dragon.elements.every((element) => pool.has(element)) && !named && !hint.required_elements.length) return no;
    if (hint.required_dragons.length === 2) {
      const left = [a.name, b.name];
      for (const name of hint.required_dragons) {
        const index = left.indexOf(name);
        if (index < 0) return no;
        left.splice(index, 1);
      }
    } else if (hint.required_dragons.length === 1 && a.name !== hint.required_dragons[0] && b.name !== hint.required_dragons[0]) {
      return no;
    }
    if (hint.required_elements.length) {
      const extended = new Set(pool);
      if (cave === CAVES.Rift && (requiresTrait || hint.rift_alignment)) extended.add(RIFT);
      if (!hint.required_elements.every((element) => extended.has(element))) return no;
    }
    if (hint.minimum_elements && pool.size + (cave === CAVES.Rift ? 1 : 0) < hint.minimum_elements) return no;
    for (const element of hint.both_parents_elements) {
      if (element === RIFT ? cave !== CAVES.Rift : !(has(a, element) && has(b, element))) return no;
    }
  }
  if (!caveAllows(dragon, hint, parents, cave)) return no;
  if (requiresTrait && !traitsFit(hint, parents)) return no;
  const notes = [];
  if (hint.required_time) notes.push(`${hint.required_time.toLowerCase()} only`);
  if (hint.required_weather) notes.push(`${hint.required_weather} weather only`);
  if (hint.rift_alignment) notes.push(`${hint.rift_alignment} alignment only`);
  return { ok: true, notes };
}

// A parent hatching from its own pair (the parent rule), with the sandbox's exceptions.
function parentResult(parent, parents, cave) {
  const dragon = parent.dragon;
  if (cannotHatch(dragon) || dragon.rarity === "Gemstone") return false;
  if (isPrimary(dragon) && parents.every((p) => isRiftDragon(p.dragon))) return false;
  if (isRiftDragon(dragon) && parents.some((p) => isPrimary(p.dragon))) return false;
  if (isRiftDragon(dragon) && cave !== CAVES.Rift) return false;
  return true;
}

// The chance of one result, from the wiki's odds. -> number in 0..1, or null (not given).
// ownedCount: how many of that dragon you already have (0, 1, 2+).
function oddsOf(dragon, parents, cave, world, ownedCount = 0) {
  const odds = world.odds?.get(String(dragon.id));
  if (!odds) return null;
  const copies = parents.filter((parent) => parent.dragon.id === dragon.id).length;
  if (copies) {
    const table = copies === 2 ? odds.cloneDouble : odds.cloneSingle;
    const value = table[cave];
    return typeof value === "number" ? value : null;
  }
  if (!odds.breed.length) return null;
  return odds.breed[Math.min(ownedCount, odds.breed.length - 1)];
}

// Everything `parents` can hatch in `cave`, rarest chance first, then those with no
// odds (primaries, hybrids…). -> [{ id, name, rarity, odds (number|null), parent, notes }]
// player: { owned: Set(id), ownedCount?: Map(id -> n) }; available(dragon): bred now?
function outcomes(parents, { world, player, cave, available }) {
  const [a, b] = parents;
  if (!canBreed(a.dragon, b.dragon)) return [];
  const pool = poolOf(a.dragon, b.dragon);
  const count = (dragon) => player.ownedCount?.get(String(dragon.id)) ?? (player.owned.has(String(dragon.id)) ? 1 : 0);
  const results = new Map();
  for (const parent of parents) {
    if (results.has(String(parent.dragon.id)) || !parentResult(parent, parents, cave)) continue;
    results.set(String(parent.dragon.id), { dragon: parent.dragon, parent: true, notes: [] });
  }
  for (const dragon of world.dragons.values()) {
    if (results.has(String(dragon.id))) continue;
    const check = hatchable(dragon, world.hints.get(String(dragon.id)), parents, pool, cave, available);
    if (check.ok) results.set(String(dragon.id), { dragon, parent: false, notes: check.notes });
  }
  return [...results.values()].map(({ dragon, parent, notes }) => ({
    id: String(dragon.id),
    name: dragon.name,
    rarity: dragon.rarity,
    odds: oddsOf(dragon, parents, cave, world, count(dragon)),
    parent,
    notes
  })).sort((x, y) => (x.odds === null) - (y.odds === null) || (y.odds ?? 0) - (x.odds ?? 0) || x.name.localeCompare(y.name));
}

// Elements the target asks for (its own, plus required elements), without Rift.
function neededElements(target, hint) {
  return new Set([...target.elements, ...(hint?.required_elements || []), ...(hint?.both_parents_elements || [])].filter((element) => element !== RIFT));
}

// One candidate pair for a target -> its score, or null if the pair can't hatch it.
// parents: [{ dragon, trait, owned, ready }] (ready = usable as is: owned, and with the
// right trait where one is needed). ctx: { world, player, available }.
// trusted: the caller already checked the pair fits (the Rift page's trait rules),
// so only the score is worked out.
function scorePair(target, parents, ctx, { detail = true, trusted = false } = {}) {
  const hint = ctx.world.hints.get(String(target.id));
  const cave = caveFor(target, hint);
  if (!canBreed(parents[0].dragon, parents[1].dragon)) return null;
  const pool = poolOf(parents[0].dragon, parents[1].dragon);
  const isParent = parents.some((parent) => parent.dragon.id === target.id);
  // The target's own availability is shown elsewhere; here only the hint's rules count.
  if (!trusted && !isParent && !hatchable(target, hint, parents, pool, cave, () => true).ok) return null;
  const needed = neededElements(target, hint);
  const extra = [...pool].filter((element) => element !== RIFT && !needed.has(element)).length;
  const ownedCount = ctx.player.ownedCount?.get(String(target.id)) ?? (ctx.player.owned.has(String(target.id)) ? 1 : 0);
  const chance = oddsOf(target, parents, cave, ctx.world, ownedCount);
  // Other rare results with odds (what you're competing with); only worked out when asked.
  let competing = null;
  if (detail) {
    competing = 0;
    for (const result of outcomes(parents, { ...ctx, cave })) if (result.id !== String(target.id) && result.odds !== null) competing += result.odds;
  }
  const notOwnedSeconds = parents.filter((parent) => !parent.owned).reduce((sum, parent) => sum + (parent.dragon.breeding_seconds ?? 0), 0);
  return {
    parents: parents.map((parent) => ({ id: String(parent.dragon.id), name: parent.dragon.name, trait: parent.trait ?? null, owned: Boolean(parent.owned), ready: Boolean(parent.ready), buy: Boolean(parent.buy) })),
    cave,
    chance,
    extra,
    competing,
    ready: parents.filter((parent) => parent.ready).length,
    owned: parents.filter((parent) => parent.owned).length,
    // What getting the parents takes: 0 owned, 1 buy for DragonCash, 3 breed first.
    cost: parents.reduce((sum, parent) => sum + (parent.cost ?? (parent.owned ? 0 : 3)), 0),
    seconds: notOwnedSeconds
  };
}

// Best first: higher chance, then (ties) fewer extra elements in the pool and fewer
// competing rare results, parents you already own (then can buy), parents already
// with the right trait, less breeding time for parents you'd still need.
function comparePairs(x, y) {
  return (y.chance ?? -1) - (x.chance ?? -1) ||
    x.extra - y.extra ||
    (x.competing ?? 0) - (y.competing ?? 0) ||
    (x.cost ?? 0) - (y.cost ?? 0) ||
    y.ready - x.ready ||
    x.seconds - y.seconds ||
    x.parents.map((p) => p.name).join("+").localeCompare(y.parents.map((p) => p.name).join("+"));
}

// candidates -> scored, ranked pairs (each pair once). Competing odds are worked out
// for the best `detailFor` only, so long lists stay fast.
function rankPairs(target, candidates, ctx, { detailFor = 8, trusted = false } = {}) {
  const seen = new Set();
  const scored = [];
  for (const parents of candidates) {
    const key = parents.map((parent) => `${parent.dragon.id}:${parent.trait ?? ""}`).sort().join("+");
    if (seen.has(key)) continue;
    seen.add(key);
    const score = scorePair(target, parents, ctx, { detail: false, trusted });
    if (score) scored.push({ score, parents });
  }
  scored.sort((x, y) => comparePairs(x.score, y.score));
  const top = scored.slice(0, detailFor).map(({ parents }) => scorePair(target, parents, ctx, { trusted }));
  top.sort(comparePairs);
  return [...top, ...scored.slice(detailFor).map(({ score }) => score)];
}

// For a card: the best pair, the best with what you own (when different), and others.
// -> { chance, best, bestOwned, others } (pairs as from scorePair; null when none).
function pickPairs(ranked, { others = 3 } = {}) {
  if (!ranked.length) return { chance: null, best: null, bestOwned: null, others: [] };
  const best = ranked[0];
  const owned = ranked.find((pair) => pair.ready === 2) || null;
  const rest = ranked.filter((pair) => pair !== best && pair !== owned).slice(0, others);
  return { chance: best.chance, best, bestOwned: owned && owned !== best ? owned : null, others: rest };
}

const percent = (odds) => (odds === null || odds === undefined ? null
  : odds >= 0.1 ? `${Math.round(odds * 100)}%` : `${Math.round(odds * 1000) / 10}%`);

// What's assumed in every estimate (shown next to the ≈).
const ASSUMPTIONS = "Wiki base odds. Parent level (11+ is better) and the Epic Breeding Island aren't counted; primaries and hybrids have no odds.";

module.exports = {
  ASSUMPTIONS,
  CAVES,
  TRAITS,
  canBreed,
  canHaveTrait,
  caveFor,
  comparePairs,
  hatchable,
  isPrimary,
  neededElements,
  oddsOf,
  outcomes,
  percent,
  pickPairs,
  poolOf,
  possibleTraits,
  rankPairs,
  scorePair
};
