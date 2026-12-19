// DragonVale rules as pure functions: availability, what a breeding hint asks
// for, a suggested parent pair, pathways (what to breed first) and rift groups.
//
// A "world" is the shared wiki facts: { dragons: Map(id -> dragon), byName,
// hints: Map(dragonId -> hint) }. A "player" is { owned: Set(id), today,
// limited: Map(id -> ends_on|null), event: null | { name, custom, endsOn,
// dragons: Map(id -> { breedable, ends_on }) } }.

const MAX_DEPTH = 6;

// ---- Availability ----

// -> { state: available | unavailable | unsure, kind: permanent | limited | event | null, until, breedable, label }
function availabilityOf(dragon, player) {
  const { today, limited, event } = player;
  if (!dragon.is_limited) return { state: "available", kind: "permanent", until: null, breedable: true, label: "Permanent" };
  if (event && !event.custom && event.dragons.has(String(dragon.id))) {
    const entry = event.dragons.get(String(dragon.id));
    const until = entry.ends_on || event.endsOn || null;
    if (until && until < today) return { state: "unsure", kind: "event", until, breedable: entry.breedable, label: "Availability unsure" };
    return { state: "available", kind: "event", until, breedable: entry.breedable, label: entry.breedable ? `${event.name}` : `${event.name} (not breedable)` };
  }
  if (limited.has(String(dragon.id))) {
    const until = limited.get(String(dragon.id)) || null;
    if (until && until < today) return { state: "unsure", kind: "limited", until, breedable: true, label: "Availability unsure" };
    return { state: "available", kind: "limited", until, breedable: true, label: "Limited" };
  }
  // A typed event has no dragon list, so any limited dragon might be in it.
  if (event?.custom) return { state: "unsure", kind: null, until: null, breedable: true, label: "Availability unsure" };
  return { state: "unavailable", kind: null, until: null, breedable: false, label: "Not available now" };
}

const isBuyable = (dragon) => dragon?.buy_currency === "DragonCash";

// ---- What a hint asks for ----

const list = (items) => items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

function counts(items) {
  const map = new Map();
  for (const item of items) map.set(item, (map.get(item) || 0) + 1);
  return map;
}

const RIFT = "Rift";
const bredInRift = (hint) => hint.required_elements.includes(RIFT);
const parentElements = (hint) => hint.required_elements.filter((element) => element !== RIFT);

// Plain-language lines for a hint (facts from the wiki, no flavour text).
function describeHint(hint) {
  if (!hint) return { lines: ["The wiki has no breeding hint for this dragon."], breedable: false };
  const lines = [];
  let breedable = true;
  if (hint.required_artifacts.length) {
    lines.push(`Not bred: built from ${list(hint.required_artifacts)}.`);
    breedable = false;
  }
  if (hint.is_evolution) {
    lines.push(`Evolves from another dragon${hint.required_decorations.length ? ` with ${list(hint.required_decorations)}` : ""}.`);
    breedable = false;
  } else if (hint.required_decorations.length) lines.push(`Needs ${list(hint.required_decorations)}.`);
  if (hint.required_dragons.length) lines.push(`Parents: ${list(hint.required_dragons)}.`);
  // "Rift" among the elements comes from breeding in the Rift, not from a parent:
  // the wiki lists fixed parents without it (Viridian = Dodo + Malachite).
  const elementCounts = counts(parentElements(hint));
  if (bredInRift(hint)) lines.push("Bred in the Rift.");
  if (elementCounts.size) {
    const parts = [...elementCounts].map(([element, count]) => (count > 1 ? `${element} (both parents)` : element));
    lines.push(`${hint.required_dragons.length ? "Plus elements" : "Elements"} between the parents: ${list(parts)}.`);
  }
  if (hint.both_parents_elements.length) lines.push(`Each parent needs: ${list(hint.both_parents_elements)}.`);
  if (hint.minimum_elements) lines.push(`At least ${hint.minimum_elements} different elements between the parents.`);
  if (hint.any_pair) lines.push("Any two dragons can breed it.");
  if (hint.required_traits.length) lines.push(`Traits: ${list(hint.required_traits)}.`);
  if (hint.required_dragon_traits.length) lines.push(`Parent traits: ${list(hint.required_dragon_traits)}.`);
  if (hint.rift_alignment) lines.push(`Rift alignment: ${hint.rift_alignment}.`);
  if (hint.required_cave) lines.push(hint.required_cave === "Any" ? "Any breeding cave." : `Breed in the ${hint.required_cave} breeding cave.`);
  if (hint.required_clone_cave) lines.push(`Clone cave: ${hint.required_clone_cave}.`);
  if (hint.required_weather) lines.push(`Weather: ${hint.required_weather}.`);
  if (hint.required_time) lines.push(`Time of day: ${hint.required_time}.`);
  const ownedElements = hint.prerequisites?.Owned?.Elements;
  if (Array.isArray(ownedElements) && ownedElements.length) lines.push(`You must own a ${list(ownedElements)} dragon first.`);
  else if (hint.prerequisites) lines.push("Has another requirement (see the wiki).");
  if (!lines.length) lines.push("The wiki lists no breeding requirements.");
  return { lines, breedable };
}

// ---- Suggested pair ----

// Dragons a pair may use: owned ones, DragonCash primaries, and dragons that
// can be bred right now. Sorted best first (owned, then buyable, then fewest elements).
function candidatePool(world, player, excludeId) {
  const pool = [];
  for (const dragon of world.dragons.values()) {
    if (String(dragon.id) === String(excludeId) || dragon.in_wiki === false) continue;
    const owned = player.owned.has(String(dragon.id));
    const buy = isBuyable(dragon);
    if (!owned && !buy) {
      const hint = world.hints.get(String(dragon.id));
      const availability = availabilityOf(dragon, player);
      if (!hint || availability.state !== "available" || !availability.breedable || !describeHint(hint).breedable) continue;
    }
    pool.push({ dragon, owned, buy, cost: owned ? 0 : buy ? 1 : 3 });
  }
  pool.sort((a, b) => a.cost - b.cost || a.dragon.elements.length - b.dragon.elements.length || (a.dragon.wiki_order ?? 1e9) - (b.dragon.wiki_order ?? 1e9));
  return pool;
}

function covers(hint, a, b) {
  const pair = [a.dragon.elements, b.dragon.elements];
  for (const [element, count] of counts(parentElements(hint))) {
    if (pair.filter((elements) => elements.includes(element)).length < count) return false;
  }
  for (const element of hint.both_parents_elements) {
    if (!pair.every((elements) => elements.includes(element))) return false;
  }
  if (hint.minimum_elements && new Set(pair.flat()).size < hint.minimum_elements) return false;
  return true;
}

// Pairs that fit the hint, best first (fewest dragons you'd still need), at
// most one per first parent. -> [{ parents: [dragon, dragon], owned: n }]
function suggestPairs(target, world, player, { limit = 4, pool = candidatePool(world, player, null) } = {}) {
  const hint = world.hints.get(String(target.id));
  if (!hint || !describeHint(hint).breedable) return [];
  const usable = pool.filter((item) => String(item.dragon.id) !== String(target.id));
  const entry = (dragon) => usable.find((item) => item.dragon.id === dragon.id) ||
    { dragon, owned: player.owned.has(String(dragon.id)), buy: isBuyable(dragon), cost: player.owned.has(String(dragon.id)) ? 0 : 3 };
  const result = (a, b) => ({ parents: [a.dragon, b.dragon], owned: [a, b].filter((item) => item.owned).length, score: a.cost + b.cost });
  const fixed = hint.required_dragons.map((name) => world.byName.get(name)).filter(Boolean).map(entry);

  if (fixed.length >= 2) return [result(fixed[0], fixed[1])];
  const found = [];
  if (fixed.length === 1) {
    for (const b of usable) {
      if (b.dragon.id !== fixed[0].dragon.id && covers(hint, fixed[0], b)) found.push(result(fixed[0], b));
      if (found.length >= limit) break;
    }
    return found;
  }
  const needed = new Set([...parentElements(hint), ...hint.both_parents_elements]);
  const seen = new Set();
  for (const a of usable) {
    if (needed.size && !hint.minimum_elements && !a.dragon.elements.some((element) => needed.has(element))) continue;
    // usable is sorted by cost: stop once nothing later can beat the worst kept pair.
    if (found.length >= limit && a.cost + usable[0].cost >= found[found.length - 1].score) break;
    const b = usable.find((item) => item !== a && covers(hint, a, item));
    if (!b) continue;
    const key = [a.dragon.id, b.dragon.id].sort().join("+");
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(result(a, b));
    found.sort((x, y) => x.score - y.score);
    if (found.length > limit) found.length = limit;
  }
  return found;
}

const suggestPair = (target, world, player) => suggestPairs(target, world, player, { limit: 1 })[0] || null;

// ---- What two parents make ----

// Does the hint say anything a pair can be checked against?
const hasPairRule = (hint) => Boolean(hint.required_dragons.length || parentElements(hint).length ||
  hint.both_parents_elements.length || hint.minimum_elements || hint.any_pair);

const isPrimary = (dragon) => isBuyable(dragon) && dragon.elements.length === 1;

// Dragons two parents can breed. exact: the hint names these parents (and any
// elements it also asks for are covered), available now. possible: no named
// parents, the pair covers the elements, available now. exactNotNow: named
// these parents but can't be bred at the moment (shown as a note).
function childrenOf(parentA, parentB, world, player) {
  const pair = [{ dragon: parentA }, { dragon: parentB }];
  const exact = [];
  const possible = [];
  const exactNotNow = [];
  for (const dragon of world.dragons.values()) {
    if (dragon.in_wiki === false) continue;
    const hint = world.hints.get(String(dragon.id));
    const availability = availabilityOf(dragon, player);
    const now = availability.state === "available" && availability.breedable;
    // Primaries (Fire, Plant…) have no wiki hint: a parent with the element can breed one.
    if (!hint && isPrimary(dragon)) {
      if (now && pair.some(({ dragon: parent }) => parent.elements.includes(dragon.elements[0]))) possible.push({ dragon, availability });
      continue;
    }
    if (!hint || !describeHint(hint).breedable || !hasPairRule(hint)) continue;
    if (hint.required_dragons.length) {
      // Every named parent must be one of the two (a dragon named twice needs both).
      const left = [String(parentA.id), String(parentB.id)];
      const fits = hint.required_dragons.every((name) => {
        const index = left.indexOf(String(world.byName.get(name)?.id));
        if (index < 0) return false;
        left.splice(index, 1);
        return true;
      });
      if (!fits || !covers(hint, ...pair)) continue;
      (now ? exact : exactNotNow).push({ dragon, availability });
    } else if (now && (hint.any_pair || covers(hint, ...pair))) {
      possible.push({ dragon, availability });
    }
  }
  // Ones you don't own first, then event, limited, permanent; game order inside each.
  const rank = { event: 0, limited: 1, permanent: 2 };
  const order = (a, b) => player.owned.has(String(a.dragon.id)) - player.owned.has(String(b.dragon.id)) ||
    (rank[a.availability.kind] ?? 3) - (rank[b.availability.kind] ?? 3) ||
    (a.dragon.wiki_order ?? 1e9) - (b.dragon.wiki_order ?? 1e9);
  return { exact: exact.sort(order), possible: possible.sort(order), exactNotNow: exactNotNow.sort(order) };
}

// ---- Pathways ----

// Tree from the target down to dragons you own or can buy. Node:
// { id, name, status: owned | buy | breed | special | loop | deep, complete, lines?, parents?: [node, node] }
// Tries other pairs when a branch can't be finished (a loop, a dragon that
// isn't bred, too deep), within a fixed budget so it stays fast.
function buildPathway(targetId, world, player) {
  const root = world.dragons.get(String(targetId));
  if (!root) return null;
  const pool = candidatePool(world, player, null);
  const pairsFor = new Map();
  let budget = 120;

  function build(id, depth, stack) {
    const dragon = world.dragons.get(String(id));
    const node = { id: String(dragon.id), name: dragon.name };
    if (depth > 0 && player.owned.has(node.id)) return { ...node, status: "owned", complete: true };
    if (depth > 0 && isBuyable(dragon)) return { ...node, status: "buy", complete: true };
    if (stack.includes(node.id)) return { ...node, status: "loop", complete: false };
    if (depth >= MAX_DEPTH) return { ...node, status: "deep", complete: false };
    const described = describeHint(world.hints.get(node.id));
    if (!described.breedable) return { ...node, status: "special", complete: false, lines: described.lines };
    if (!pairsFor.has(node.id)) pairsFor.set(node.id, suggestPairs(dragon, world, player, { pool }));
    const pairs = pairsFor.get(node.id);
    if (!pairs.length) {
      return { ...node, status: "special", complete: false, lines: [...described.lines, "No pair of dragons you own, can buy or can breed now fits."] };
    }
    let first = null;
    for (const [index, pair] of pairs.entries()) {
      if (index > 0 && budget-- <= 0) break;
      const parents = pair.parents.map((parent) => build(parent.id, depth + 1, [...stack, node.id]));
      const result = { ...node, status: "breed", complete: parents.every((parent) => parent.complete), lines: described.lines, parents };
      if (result.complete) return result;
      first ||= result;
    }
    return first;
  }

  const tree = build(root.id, 0, []);
  if (player.owned.has(String(root.id))) tree.alreadyOwned = true;
  return tree;
}

// Breed steps in the order to do them (deepest first), each dragon once.
function pathwaySteps(tree) {
  const steps = [];
  const seen = new Set();
  (function walk(node) {
    if (!node || node.status !== "breed") return;
    for (const parent of node.parents) walk(parent);
    if (seen.has(node.id)) return;
    seen.add(node.id);
    steps.push({ dragonId: node.id, name: node.name, parents: node.parents.map((parent) => parent.name) });
  })(tree);
  return steps;
}

// ---- Rift ----

const NO_ALIGNMENT = "No specific alignment";

function isRiftOnly(dragon, hint) {
  return dragon.elements.includes("Rift") || hint?.required_cave === "Rift" || Boolean(hint?.rift_alignment);
}

// -> [{ alignment, dragons: [dragon] }], alignments A to Z, then "No specific alignment".
function riftGroups(world) {
  const groups = new Map();
  for (const dragon of world.dragons.values()) {
    if (dragon.in_wiki === false) continue;
    const hint = world.hints.get(String(dragon.id));
    if (!isRiftOnly(dragon, hint)) continue;
    const key = hint?.rift_alignment || NO_ALIGNMENT;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(dragon);
  }
  const order = (dragons) => dragons.sort((a, b) => (a.wiki_order ?? 1e9) - (b.wiki_order ?? 1e9) || a.name.localeCompare(b.name));
  return [...groups.keys()]
    .sort((a, b) => (a === NO_ALIGNMENT) - (b === NO_ALIGNMENT) || a.localeCompare(b))
    .map((alignment) => ({ alignment, dragons: order(groups.get(alignment)) }));
}

// Dragons you don't own that can be bred now (permanent, limited on sale, current event's).
function availableNow(world, player) {
  const out = [];
  for (const dragon of world.dragons.values()) {
    if (dragon.in_wiki === false || player.owned.has(String(dragon.id))) continue;
    const availability = availabilityOf(dragon, player);
    if (availability.state !== "available" || !availability.breedable) continue;
    if (!describeHint(world.hints.get(String(dragon.id))).breedable) continue;
    out.push({ dragon, availability });
  }
  // Event dragons first, then limited, then permanent; game order inside each.
  const rank = { event: 0, limited: 1, permanent: 2 };
  return out.sort((a, b) => rank[a.availability.kind] - rank[b.availability.kind] ||
    (a.dragon.wiki_order ?? 1e9) - (b.dragon.wiki_order ?? 1e9));
}

module.exports = {
  NO_ALIGNMENT,
  availabilityOf,
  availableNow,
  buildPathway,
  candidatePool,
  childrenOf,
  describeHint,
  isBuyable,
  isRiftOnly,
  pathwaySteps,
  riftGroups,
  suggestPair,
  suggestPairs
};
