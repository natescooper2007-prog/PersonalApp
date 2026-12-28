// A Rift card's contents, shared by the Rift breeding page and a dragon's page:
// what it needs (parents, traits, alignment, cave), how close you are, and Got it.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, traitPicker } from "./common.js";
import { approx, pairRow } from "./odds.js";

export const STATUS_TEXT = {
  ready: "Ready to breed",
  missing1: "Missing 1 parent",
  missing2: "Missing 2 parents",
  unknown: "Unknown"
};

export const statusPill = (status) => el("span", { class: `dv-status dv-status-${status}` }, STATUS_TEXT[status]);

// The card's odds: the pair to use (and others) with chances, and the best possible
// pair when it beats yours. card.odds from core/dragonvale-rift.js.
export function riftOdds(api, card) {
  const odds = card.odds;
  if (!odds) return null;
  const [best, ...others] = odds.pairs;
  return el("div", { class: "dv-odds" },
    best ? pairRow(api, best, { targetId: card.id, label: "Use from your Rift" }) : null,
    !best && odds.percent ? el("p", { class: "dv-rift-line" }, el("strong", {}, "Chance once you have a pair: "), approx(odds.percent)) : null,
    odds.bestPossible ? pairRow(api, odds.bestPossible, { targetId: card.id, label: "Best possible", need: odds.bestPossible.need, needWhere: " in your Rift" }) : null,
    others.length
      ? el("details", { class: "dv-odds-others" }, el("summary", {}, `Other options (${others.length})`),
        others.map((pair) => pairRow(api, pair, { targetId: card.id })))
      : null);
}

const dragonLinkText = (id, name) => el("a", { class: "dv-inline-link", href: `${BASE}/dragon/${id}` }, name);

export function riftRequirement(card) {
  return el("div", { class: "dv-rift-needs" },
    card.requirement ? el("p", { class: "dv-rift-requirement" }, card.requirement) : null,
    el("p", { class: "dv-rift-tags" },
      el("span", { class: "dv-tag dv-tag-rift" }, card.alignment ? `${card.alignment} alignment` : "No specific alignment"),
      card.cave ? el("span", { class: "dv-tag" }, `${card.cave} cave`) : null));
}

// What to do next, by status.
export function riftStatus(card) {
  if (card.status === "ready") {
    if (card.odds?.pairs.length) return null;
    return el("div", { class: "dv-rift-status" },
      el("p", { class: "dv-rift-line" }, el("strong", {}, "Use from your Rift: "), card.use.join(" + ")));
  }
  if (card.status === "missing1") {
    return el("div", { class: "dv-rift-status" },
      el("p", { class: "dv-rift-line" }, el("strong", {}, "You have: "), card.have),
      el("p", { class: "dv-rift-line" }, el("strong", {}, "Need: "), card.need),
      card.candidates.length
        ? el("ul", { class: "dv-rift-candidates", "aria-label": "Dragons that would fit" }, card.candidates.map((candidate) => el("li", {},
          dragonLinkText(candidate.id, `${candidate.name}${card.needTrait ? ` · ${card.needTrait}` : ""}`),
          el("span", { class: "dv-rift-note" }, candidate.note),
          el("a", { class: "dv-mini-path", href: `${BASE}/pathways/${candidate.id}`, "aria-label": `Pathway to ${candidate.name}` }, icon("path"), "Pathway"))))
        : null,
      card.wrongTrait?.length
        ? el("p", { class: "dv-rift-note" }, `Don't count (wrong trait): ${card.wrongTrait.join(", ")}`)
        : null,
      card.traitNote ? el("p", { class: "dv-rift-note" }, card.traitNote) : null);
  }
  if (card.status === "missing2") {
    return el("div", { class: "dv-rift-status" },
      el("p", { class: "dv-rift-line" }, "None of your rift dragons fit yet: you need both parents."),
      card.traitNote ? el("p", { class: "dv-rift-note" }, card.traitNote) : null);
  }
  return el("div", { class: "dv-rift-status" },
    el("ul", { class: "dv-rift-missing" }, (card.missing || ["The wiki doesn't say."]).map((line) => el("li", {}, line))),
    el("p", { class: "dv-rift-note" }, "Shown as unknown rather than guessed."));
}

// Got it: asks which trait it came out with (skipped when it can only have one, or
// none; every rift-only dragon on the wiki has one fixed trait, shown on the button).
// onDone({ gotId, name, trait }) after the server saved it.
export function gotItControl({ api, card, toast, onDone, busy = () => false, setBusy = () => {} }) {
  const node = el("div", { class: "dv-got-it" });
  const save = async (trait) => {
    if (busy()) return;
    setBusy(true);
    try {
      const result = await api.post(`${API}/rift/got`, { dragonId: card.id, ...(trait === undefined ? {} : { trait }) });
      onDone(result);
    } catch (error) {
      toast.show(error.message, { error: true });
    } finally {
      setBusy(false);
    }
  };
  const button = () => el("button", {
    type: "button",
    class: "button button-primary dv-got-button",
    onclick: () => (card.traits.length > 1 ? ask() : save(undefined))
  }, icon("check"), card.traits.length === 1 ? `Got it · ${card.traits[0]}` : "Got it");
  function ask() {
    const picker = traitPicker(card.traits, { none: false, label: `Trait your ${card.name} came out with`, onPick: (trait) => save(trait) });
    node.replaceChildren(
      el("p", { class: "dv-got-ask" }, `Which trait did your ${card.name} come out with?`),
      picker.node,
      el("button", { type: "button", class: "button button-secondary", onclick: () => node.replaceChildren(button()) }, "Cancel"));
  }
  node.append(button());
  return node;
}

// The toast after a Got it, with Undo.
export function gotItToast({ api, toast, result, reload }) {
  toast.show(`${result.name}${result.trait ? ` · ${result.trait}` : ""} added to your Rift and marked owned.`, {
    actionLabel: "Undo",
    ms: 8000,
    onAction: async () => {
      try {
        await api.post(`${API}/rift/got/${result.gotId}/undo`);
        toast.show("Undone.", { ms: 2000 });
      } catch (error) {
        toast.show(error.message, { error: true });
      }
      reload();
    }
  });
}
