// Rift breeding with traits, as pure functions.
//
// What the wiki says (Traits, Rift Breeding, Transfiguration Tower pages, and
// Data:BreedingHints.json), and so what this does:
//   - Ten traits, the primary elements. A dragon's trait is its own: this never
//     suggests a dragon with a different trait, or changing one.
//   - Which traits a dragon can have: dv_dragons.traits ({ Available: "All" },
//     { Default: "Water" } = only that one, null = none).
//   - RequiredDragonTraits pairs with RequiredDragons in the same order
//     (Viridian: Dodo with Fire + Malachite with Light).
//   - RequiredTraits: at least one parent has each trait (Kampos: a Water trait).
//   - "Rift" among RequiredElements means bred in the Rift, not a parent element.
//   - RiftAlignment and RequiredCave are conditions to show, not parents.
//   - Which trait a newly bred dragon gets: the wiki only says the matching
//     alignment makes that trait more likely. Whether parents pass on their
//     traits: unknown (never promised).
//
// Inputs: world (core/dragonvale-breeding.js, dragons carry `traits`), the rift
// inventory [{ id, dragonId, trait|null, count }], owned Set(id), favorites Set(id).

const { describeHint, isRiftOnly, NO_ALIGNMENT, oddsContext, suggestPairs } = require("./dragonvale-breeding");

const { TRAITS, canHaveTrait, comparePairs, percent, possibleTraits, rankPairs } = require("./dragonvale-odds");
const RIFT = "Rift";
const MAX_CANDIDATES = 3;

const counts = (items) => items.reduce((map, item) => map.set(item, (map.get(item) || 0) + 1), new Map());

// A target's hint -> what the two parents need, or { known: false, missing }.
function requirementsOf(target, world) {
  const hint = world.hints.get(String(target.id));
  if (!hint) return { known: false, missing: [`The wiki has no breeding hint for ${target.name}.`] };
  if (!describeHint(hint).breedable) return { known: false, missing: [`${target.name} isn't bred (see its wiki page).`] };
  const missing = [];
  let slots = null;
  if (hint.required_dragons.length === 2) {
    const traits = hint.required_dragon_traits;
    if (traits.length && traits.length !== 2) missing.push("The wiki lists parent traits that don't line up with the two parents.");
    slots = hint.required_dragons.map((name, index) => {
      const dragon = world.byName.get(name);
      if (!dragon) missing.push(`The parent “${name}” isn't in the dragon list.`);
      return { name, dragonId: dragon ? String(dragon.id) : null, trait: traits[index] || null };
    });
  } else if (hint.required_dragons.length) {
    missing.push(`The wiki names ${hint.required_dragons.length} parent(s) for ${target.name}, not a pair.`);
  }
  const elements = hint.required_elements.filter((element) => element !== RIFT);
  const rule = {
    known: !missing.length,
    missing,
    slots,
    elements: counts(elements),
    bothElements: hint.both_parents_elements,
    minimumElements: hint.minimum_elements || null,
    anyTraits: hint.required_traits,
    alignment: hint.rift_alignment || null,
    cave: hint.required_cave || null
  };
  if (rule.known && !slots && !elements.length && !rule.bothElements.length && !rule.minimumElements && !rule.anyTraits.length && !hint.any_pair) {
    return { known: false, missing: [`The wiki's hint for ${target.name} doesn't say which parents or elements it needs.`] };
  }
  return rule;
}

// "Dodo · Fire trait + Malachite · Light trait", or the elements and traits.
function requirementText(rule) {
  if (!rule.known) return "Unknown requirements";
  const parts = [];
  if (rule.slots) parts.push(rule.slots.map((slot) => `${slot.name}${slot.trait ? ` · ${slot.trait} trait` : ""}`).join(" + "));
  if (rule.elements.size) parts.push([...rule.elements].map(([element, n]) => (n > 1 ? `${element} (both)` : element)).join(" + "));
  if (rule.bothElements.length) parts.push(`each parent ${rule.bothElements.join(" + ")}`);
  if (rule.minimumElements) parts.push(`${rule.minimumElements}+ elements`);
  for (const trait of rule.anyTraits) parts.push(`at least one ${trait} trait`);
  return parts.join(" · ") || "Any two dragons";
}

// A parent (an inventory entry or a dragon with a trait) -> { dragon, trait }.
const fitsSlot = (parent, slot) => parent.dragon.id === slot.dragonId && (!slot.trait || parent.trait === slot.trait);

// Does this pair meet everything the parents are asked for?
function pairFits(rule, a, b) {
  if (rule.slots && !((fitsSlot(a, rule.slots[0]) && fitsSlot(b, rule.slots[1])) || (fitsSlot(b, rule.slots[0]) && fitsSlot(a, rule.slots[1])))) return false;
  for (const [element, n] of rule.elements) {
    if ([a, b].filter((p) => p.dragon.elements.includes(element)).length < n) return false;
  }
  for (const element of rule.bothElements) if (![a, b].every((p) => p.dragon.elements.includes(element))) return false;
  if (rule.minimumElements && new Set([...a.dragon.elements, ...b.dragon.elements]).size < rule.minimumElements) return false;
  for (const trait of rule.anyTraits) if (a.trait !== trait && b.trait !== trait) return false;
  return true;
}

// With `parent` as one of the two: what the other one must be, or null if no
// partner can make it work. -> { dragonId?, name?, elements: [], bothElements: [], trait }
function partnerNeeds(rule, parent) {
  if (rule.slots) {
    const index = rule.slots.findIndex((slot) => fitsSlot(parent, slot));
    if (index < 0) return null;
    const other = rule.slots[1 - index];
    return { dragonId: other.dragonId, name: other.name, elements: [], bothElements: [], trait: other.trait };
  }
  if (rule.bothElements.some((element) => !parent.dragon.elements.includes(element))) return null;
  const elements = [];
  for (const [element, n] of rule.elements) {
    const still = n - (parent.dragon.elements.includes(element) ? 1 : 0);
    if (still > 1) return null;
    if (still === 1) elements.push(element);
  }
  const traits = rule.anyTraits.filter((trait) => parent.trait !== trait);
  if (traits.length > 1) return null;
  return { dragonId: null, name: null, elements, bothElements: rule.bothElements, trait: traits[0] || null };
}

const partnerText = (need) => [
  need.name || (need.elements.length || need.bothElements.length
    ? `a ${[...new Set([...need.elements, ...need.bothElements])].join(" + ")} dragon` : "any dragon"),
  need.trait ? `${need.trait} trait` : null
].filter(Boolean).join(" · ");

// Dragons that could be the missing partner: ones you own first, then any; never
// one that can't have the trait. -> { candidates: [{ id, name, note }], wrongTrait: ["Dodo · Water"] }
// (wrongTrait: yours that would fit but have another trait, so they don't count).
function partnerCandidates(need, world, inventory, owned) {
  const fits = (dragon) => dragon.in_wiki !== false && canHaveTrait(dragon, need.trait) &&
    (need.dragonId ? String(dragon.id) === need.dragonId
      : need.elements.every((e) => dragon.elements.includes(e)) && need.bothElements.every((e) => dragon.elements.includes(e)));
  const wrongTrait = need.trait
    ? inventory.filter((entry) => fits(entry.dragon) && entry.trait !== need.trait).map((entry) => label(entry))
    : [];
  const note = (dragon) => (owned.has(dragon.id)
    ? need.trait ? `you own one, but not in the Rift with the ${need.trait} trait` : "you own one: move it to the Rift"
    : "not owned yet");
  if (need.dragonId) {
    const dragon = world.dragons.get(need.dragonId);
    return { candidates: dragon && fits(dragon) ? [{ id: dragon.id, name: dragon.name, note: note(dragon) }] : [], wrongTrait };
  }
  // Owned first; rift-only dragons (harder to get) after the rest.
  const riftOnly = (dragon) => Number(isRiftOnly(dragon, world.hints.get(String(dragon.id))));
  const pool = [...world.dragons.values()].filter(fits);
  pool.sort((a, b) => Number(owned.has(b.id)) - Number(owned.has(a.id)) || riftOnly(a) - riftOnly(b) ||
    a.elements.length - b.elements.length || (a.wiki_order ?? 1e9) - (b.wiki_order ?? 1e9));
  return { candidates: pool.slice(0, MAX_CANDIDATES).map((dragon) => ({ id: dragon.id, name: dragon.name, note: note(dragon) })), wrongTrait };
}

const traitNote = (trait) => (trait
  ? `To get the ${trait} trait, breed it in the Rift: the ${trait} alignment makes ${trait} more likely. Whether parents pass their traits on: unknown (the wiki doesn't say).`
  : null);

const label = (entry) => `${entry.dragon.name}${entry.trait ? ` · ${entry.trait}` : " · no trait"}`;

// The best pair overall for a target (any dragons, with the traits it needs), by the
// odds model; its parents say which you'd still need. -> scored pair or null.
function bestPossible(target, world, player, inventory) {
  const [pair] = suggestPairs(target, world, player, { limit: 1, detailFor: 4 });
  if (!pair) return null;
  const inRift = (parent) => inventory.some((entry) => entry.dragon.id === parent.id && (!parent.trait || entry.trait === parent.trait));
  const parents = pair.odds.parents.map((parent) => ({ ...parent, ready: inRift(parent) }));
  return { ...pair.odds, parents, ready: parents.filter((parent) => parent.ready).length };
}

const pairLabel = (pair) => pair.parents.map((parent) => `${parent.name}${parent.trait ? ` · ${parent.trait}` : ""}`).join(" + ");
const needText = (pair) => pair.parents.filter((parent) => !parent.ready).map((parent) => `${parent.name}${parent.trait ? ` · ${parent.trait}` : ""}`);

// Odds for a card: the chance (the same for every valid pair: the wiki's rule), the
// pairs to use ranked best first, and the best possible pair when it beats yours.
function cardOdds(target, world, player, inventory, readyPairs) {
  const ctx = oddsContext(world, player);
  const ranked = readyPairs.length
    ? rankPairs(target, readyPairs.map(([a, b]) => [a, b].map((entry) => ({ dragon: entry.dragon, trait: entry.trait, owned: true, ready: true, cost: 0 }))), ctx, { trusted: true, detailFor: 4 })
    : [];
  const possible = bestPossible(target, world, player, inventory);
  const best = ranked[0] || null;
  const better = possible && (!best || comparePairs(possible, best) < 0) && needText(possible).length ? possible : null;
  const json = (pair) => pair && { label: pairLabel(pair), parents: pair.parents, chance: pair.chance, percent: percent(pair.chance), extra: pair.extra, cave: pair.cave, need: needText(pair) };
  const chance = best ? best.chance : possible ? possible.chance : null;
  return {
    chance,
    percent: percent(chance),
    pairs: ranked.slice(0, 4).map(json),
    bestPossible: json(better)
  };
}

// One target -> its card: status ready | missing1 | missing2 | unknown, plus what to use or get.
function classify(target, world, inventory, player = {}) {
  const { owned = new Set(), favorites = new Set() } = player;
  const withOdds = (card, readyPairs = []) => (!player.limited ? card : { ...card, odds: cardOdds(target, world, player, inventory, readyPairs) });
  const rule = requirementsOf(target, world);
  const base = {
    id: target.id,
    name: target.name,
    elements: target.elements,
    traits: possibleTraits(target),
    favorite: favorites.has(target.id),
    owned: owned.has(target.id) || inventory.some((entry) => entry.dragon.id === target.id),
    requirement: requirementText(rule),
    alignment: rule.alignment || null,
    cave: rule.cave || null
  };
  if (!rule.known) return { ...base, status: "unknown", missing: rule.missing };

  // Ready: two of your rift dragons (two copies need a count of 2) fit; every pair
  // that fits is ranked by the odds model and the best is the one to use.
  const fitting = [];
  for (let i = 0; i < inventory.length; i += 1) {
    for (let j = i; j < inventory.length; j += 1) {
      const a = inventory[i];
      const b = inventory[j];
      if (i === j && a.count < 2) continue;
      if (pairFits(rule, a, b)) fitting.push([a, b]);
    }
  }
  if (fitting.length) {
    const card = withOdds({ ...base, status: "ready" }, fitting);
    const top = card.odds?.pairs[0];
    const [a, b] = top ? top.parents.map((parent) => fitting.flat().find((entry) => entry.dragon.id === parent.id && entry.trait === parent.trait)) : fitting[0];
    return { ...card, use: [label(a), label(b)], useIds: [a.dragon.id, b.dragon.id] };
  }

  // Missing 1: one of yours fits, and a partner that can exist would finish it.
  let best = null;
  for (const entry of inventory) {
    const need = partnerNeeds(rule, entry);
    if (!need) continue;
    const { candidates, wrongTrait } = partnerCandidates(need, world, inventory, owned);
    if (!candidates.length) continue;
    const score = candidates.some((candidate) => owned.has(candidate.id)) ? 0 : 1;
    if (!best || score < best.score) best = { score, entry, need, candidates, wrongTrait };
    if (score === 0) break;
  }
  if (best) {
    return withOdds({
      ...base,
      status: "missing1",
      have: label(best.entry),
      need: partnerText(best.need),
      needTrait: best.need.trait,
      candidates: best.candidates,
      wrongTrait: best.wrongTrait,
      traitNote: traitNote(best.need.trait)
    });
  }
  const traitsNeeded = [...new Set([...(rule.slots || []).map((slot) => slot.trait), ...rule.anyTraits].filter(Boolean))];
  return withOdds({ ...base, status: "missing2", traitNote: traitsNeeded.length ? traitNote(traitsNeeded.join(" / ")) : null });
}

const STATUS_RANK = { ready: 0, missing1: 1, missing2: 2, unknown: 3 };

// Every rift target, classified and ordered: favorites, then ready, missing 1,
// the rest; dragons you already have go to `have` (shown collapsed at the bottom).
function riftBoard(world, inventory, player) {
  const cards = [];
  for (const dragon of world.dragons.values()) {
    if (dragon.in_wiki === false || !isRiftOnly(dragon, world.hints.get(String(dragon.id)))) continue;
    cards.push(classify(dragon, world, inventory, player));
  }
  const order = (a, b) => Number(b.favorite) - Number(a.favorite) || STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.name.localeCompare(b.name, "en", { numeric: true });
  const todo = cards.filter((card) => !card.owned).sort(order);
  const have = cards.filter((card) => card.owned).sort(order);
  const alignments = [...new Set(cards.map((card) => card.alignment).filter(Boolean))].sort();
  return {
    cards: todo,
    have,
    alignments,
    noAlignment: NO_ALIGNMENT,
    counts: {
      ready: todo.filter((card) => card.status === "ready").length,
      missing1: todo.filter((card) => card.status === "missing1").length,
      missing2: todo.filter((card) => card.status === "missing2").length,
      unknown: todo.filter((card) => card.status === "unknown").length,
      have: have.length
    }
  };
}

module.exports = {
  TRAITS,
  canHaveTrait,
  classify,
  pairFits,
  possibleTraits,
  requirementText,
  requirementsOf,
  riftBoard
};
