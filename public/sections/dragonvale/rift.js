// Rift breeding: every rift-only dragon as a card with what it needs (parents,
// traits, alignment, cave) and how close your rift dragons get you. Order:
// favorites, Ready, Missing 1, the rest; dragons you have are collapsed at the end.
// Traits are never guessed or converted (rules in core/dragonvale-rift.js).
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import {
  API, BASE, createToast, errorBox, keep, loading, ownedChip, rememberScroll, searchBox, segmented, setChildren, starButton
} from "./common.js";
import { gotItControl, gotItToast, riftOdds, riftRequirement, riftStatus, statusPill } from "./rift-card.js";

const SHOW = [["all", "All"], ["ready", "Ready"], ["missing1", "Missing 1"], ["favorites", "Favorites"]];
const NO_ALIGNMENT = "__none";

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Rift breeding");
  setBack(BASE, "Back to DragonVale");
  const toast = createToast();
  const state = {
    show: SHOW.some(([id]) => id === keep.get("rift.show", "all")) ? keep.get("rift.show", "all") : "all",
    alignment: keep.get("rift.alignment", ""),
    hideOwned: keep.get("rift.hideOwned", "0") === "1",
    q: "",
    data: null,
    busy: false
  };
  const header = el("div", { class: "dv-rift-header" });
  const filters = el("div", { class: "dv-filters" });
  const body = el("div", { class: "dv-body" }, loading());
  const page = el("div", { class: "dv-page" }, header,
    searchBox({ placeholder: "Search rift dragons", label: "Search rift dragons", delay: 120, onInput: (q) => { state.q = q; drawBody(); } }),
    filters, body, toast.node);
  const restoreScroll = rememberScroll(page);
  root.append(page);

  async function load({ restore = false } = {}) {
    try {
      state.data = await api.get(`${API}/rift`);
      drawHeader();
      drawFilters();
      drawBody();
      if (restore) restoreScroll();
    } catch (error) {
      setChildren(body, errorBox(error));
    }
  }

  function drawHeader() {
    const { counts, inventory } = state.data;
    setChildren(header,
      el("p", { class: "dv-rift-counts", "aria-live": "polite" },
        el("strong", {}, String(counts.ready)), " ready · ",
        el("strong", {}, String(counts.missing1)), " missing one parent"),
      el("a", { class: "button button-secondary dv-wide", href: `${BASE}/rift/mine` },
        icon("rift"), `My rift dragons (${inventory})`));
  }

  function drawFilters() {
    const { alignments } = state.data;
    if (state.alignment && state.alignment !== NO_ALIGNMENT && !alignments.includes(state.alignment)) state.alignment = "";
    const select = el("select", { class: "form-control dv-select", "aria-label": "Alignment" },
      el("option", { value: "" }, "All alignments"),
      alignments.map((alignment) => el("option", { value: alignment }, `${alignment} alignment`)),
      el("option", { value: NO_ALIGNMENT }, "No specific alignment"));
    select.value = state.alignment;
    select.addEventListener("change", () => { state.alignment = select.value; keep.set("rift.alignment", select.value); drawBody(); });
    const hide = el("input", { type: "checkbox", checked: state.hideOwned });
    hide.addEventListener("change", () => { state.hideOwned = hide.checked; keep.set("rift.hideOwned", hide.checked ? "1" : "0"); drawBody(); });
    setChildren(filters,
      segmented({ options: SHOW, value: state.show, label: "Show", onChange: (value) => { state.show = value; keep.set("rift.show", value); drawFilters(); drawBody(); } }),
      el("div", { class: "dv-rift-filter-row" },
        select,
        el("label", { class: "dv-check-label" }, hide, el("span", {}, "Hide owned"))));
  }

  const matches = (card) => {
    if (state.q && !card.name.toLowerCase().includes(state.q.toLowerCase())) return false;
    if (state.alignment === NO_ALIGNMENT ? card.alignment : state.alignment && card.alignment !== state.alignment) return false;
    if (state.show === "favorites") return card.favorite;
    if (state.show !== "all") return card.status === state.show;
    return true;
  };

  function cardNode(card) {
    return el("li", { class: `card dv-rift-card is-${card.status}` },
      el("div", { class: "dv-rift-head" },
        el("a", { class: "dv-rift-name", href: `${BASE}/dragon/${card.id}` }, card.name),
        starButton(api, card, { toast, onChange: () => drawBody() })),
      el("p", { class: "dv-rift-sub" }, statusPill(card.status), card.owned ? ownedChip() : null),
      riftRequirement(card),
      riftStatus(card),
      riftOdds(api, card),
      gotItControl({
        api, card, toast,
        busy: () => state.busy,
        setBusy: (value) => { state.busy = value; },
        onDone: (result) => { gotItToast({ api, toast, result, reload: () => load() }); load(); }
      }));
  }

  function drawBody() {
    const { cards, have, inventory } = state.data;
    const shown = cards.filter(matches);
    const haveShown = state.hideOwned ? [] : have.filter(matches);
    const filtered = state.q || state.alignment || state.show !== "all";
    setChildren(body,
      inventory === 0
        ? el("div", { class: "card dv-empty-card" },
          el("p", {}, "Add your rift dragons to see what you can breed."),
          el("a", { class: "button button-primary dv-wide", href: `${BASE}/rift/mine` }, icon("plus"), "Add rift dragons"))
        : null,
      filtered ? el("p", { class: "muted dv-count-line", "aria-live": "polite" }, `${shown.length} of ${cards.length} shown`) : null,
      shown.length
        ? el("ul", { class: "dv-rift-list" }, shown.map(cardNode))
        : el("p", { class: "card muted" }, filtered ? "Nothing matches these filters." : "You have every rift dragon."),
      haveShown.length
        ? el("details", { class: "dv-other-events" },
          el("summary", {}, `Already have (${haveShown.length})`),
          el("ul", { class: "dv-rift-list" }, haveShown.map(cardNode)))
        : null);
  }

  await load({ restore: true });
  return () => toast.hide();
}
