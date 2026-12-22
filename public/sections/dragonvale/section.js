// One Dragonarium section: its dragons A to Z, tap to mark owned.
// The search box filters this section's dragons by name, on the page.
import { el } from "../../js/ui.js";
import { API, BASE, createToast, errorBox, loading, prefs, searchBox, segmented, setChildren } from "./common.js";
import { dragonGrid } from "./tiles.js";

const FILTERS = [["all", "All"], ["owned", "Owned"], ["missing", "Missing"], ["favorites", "Favorites"]];

export async function render(root, { api, setTitle, setBack }, [sectionId]) {
  setBack(`${BASE}/dragonarium`, "Back to Dragonarium");
  const toast = createToast();
  const fromUrl = new URLSearchParams(location.search).get("filter");
  const state = { filter: FILTERS.some(([id]) => id === fromUrl) ? fromUrl : prefs.get("filter", "all"), owned: 0, total: 0, q: "", dragons: null };
  const header = el("div", { class: "dv-section-header" });
  const filters = el("div", { class: "dv-filters" });
  const body = el("div", { class: "dv-body" }, loading());

  const drawHeader = () => setChildren(header,
    el("p", { class: "dv-owned-count", "aria-live": "polite" }, el("strong", {}, `${state.owned}/${state.total}`), " owned"),
    el("p", { class: "muted dv-hint" }, "Tap a dragon to mark it owned. ⓘ opens its details, ☆ makes it a favorite."));

  async function load() {
    history.replaceState(null, "", `${BASE}/dragonarium/${sectionId}${state.filter === "all" ? "" : `?filter=${state.filter}`}`);
    setChildren(filters, segmented({ options: FILTERS, value: state.filter, label: "Show", onChange: (value) => { state.filter = value; prefs.set("filter", value); load(); } }));
    try {
      const data = await api.get(`${API}/sections/${sectionId}?filter=${state.filter}`);
      setTitle(data.section.name);
      Object.assign(state, { owned: data.section.owned, total: data.section.total, dragons: data.dragons });
      drawHeader();
      drawGrid();
    } catch (error) {
      setChildren(body, errorBox(error));
    }
  }

  // Tiles keep their dragon objects, so owned taps survive a new search.
  function drawGrid() {
    const q = state.q.toLowerCase();
    const shown = q ? state.dragons.filter((dragon) => dragon.name.toLowerCase().includes(q)) : state.dragons;
    setChildren(body,
      q ? el("p", { class: "muted dv-count-line", "aria-live": "polite" }, `${shown.length} of ${state.dragons.length} match “${state.q}”`) : null,
      shown.length
        ? dragonGrid({
          api, dragons: shown, toast, sectionId,
          onOwnedChange: (delta) => { state.owned += delta; drawHeader(); }
        })
        : el("p", { class: "card muted" }, q ? "No dragon in this section matches."
          : state.filter === "owned" ? "None owned in this section yet."
            : state.filter === "favorites" ? "No favorites in this section. Tap a dragon's star to add one." : "You own every dragon in this section."));
  }

  const search = searchBox({
    placeholder: "Search this section",
    label: "Search this section",
    delay: 120,
    onInput: (q) => { state.q = q; if (state.dragons) drawGrid(); }
  });

  root.append(el("div", { class: "dv-page" }, header, search, filters, body, toast.node));
  await load();
  return () => toast.hide();
}
