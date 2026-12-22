// Dragonarium: every section in game order with owned/total, a search across
// all dragons, and filters (All / Owned / Missing, category).
import { el } from "../../js/ui.js";
import { API, BASE, createToast, errorBox, loading, prefs, searchBox, segmented, setChildren } from "./common.js";
import { dragonGrid } from "./tiles.js";

const FILTERS = [["all", "All"], ["owned", "Owned"], ["missing", "Missing"], ["favorites", "Favorites"]];
const CATEGORIES = [["", "All"], ["elemental", "Elemental"], ["epic", "Epic"], ["special", "Special"]];

function progress(owned, total) {
  const bar = el("span", { class: "dv-progress-fill" });
  bar.style.width = `${total ? Math.round((owned / total) * 100) : 0}%`;
  return el("span", { class: "dv-progress", "aria-hidden": "true" }, bar);
}

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Dragonarium");
  setBack(BASE, "Back to DragonVale");
  const toast = createToast();
  const state = {
    filter: prefs.get("filter", "all"),
    category: prefs.get("category", ""),
    q: new URLSearchParams(location.search).get("q") || ""
  };
  const filters = el("div", { class: "dv-filters" });
  const body = el("div", { class: "dv-body" }, loading());
  let token = 0;

  function drawFilters() {
    setChildren(filters,
      segmented({ options: FILTERS, value: state.filter, label: "Show", onChange: (value) => { state.filter = value; prefs.set("filter", value); drawFilters(); load(); } }),
      segmented({ options: CATEGORIES, value: state.category, label: "Category", className: "dv-segmented-small", onChange: (value) => { state.category = value; prefs.set("category", value); drawFilters(); load(); } })
    );
  }

  async function load() {
    const mine = ++token;
    const params = new URLSearchParams({ filter: state.filter });
    if (state.category) params.set("category", state.category);
    // Keep the search in the address so Back from a dragon returns to it.
    history.replaceState(null, "", `${BASE}/dragonarium${state.q ? `?q=${encodeURIComponent(state.q)}` : ""}`);
    try {
      if (state.q || state.filter === "favorites") {
        params.set("q", state.q);
        const { dragons } = await api.get(`${API}/dragons?${params}`);
        if (mine !== token) return;
        setChildren(body,
          el("p", { class: "muted dv-count-line" }, dragons.length ? `${dragons.length >= 60 ? "First 60" : dragons.length} ${state.q ? "result" : "favorite"}${dragons.length === 1 ? "" : "s"}`
            : state.q ? "No dragons match." : "No favorites yet. Tap a dragon's star to add one."),
          dragons.length ? dragonGrid({ api, dragons, toast, showSections: true }) : null);
        return;
      }
      const { sections, dragons } = await api.get(`${API}/sections?${params}`);
      if (mine !== token) return;
      const shown = sections.filter((section) => state.filter === "all" ||
        (state.filter === "owned" ? section.owned > 0 : section.owned < section.total));
      const query = state.filter === "all" ? "" : `?filter=${state.filter}`;
      setChildren(body,
        el("p", { class: "muted dv-count-line" }, `${sections.length} sections · ${dragons.owned} of ${dragons.total} dragons owned`),
        shown.length
          ? el("ul", { class: "card dv-section-list" }, shown.map((section) => el("li", {},
            el("a", { class: "dv-section-row", href: `${BASE}/dragonarium/${section.id}${query}` },
              el("span", { class: "dv-section-copy" },
                el("span", { class: "dv-section-name" }, section.name),
                el("span", { class: "dv-section-meta" }, `${section.category[0].toUpperCase()}${section.category.slice(1)}`)),
              el("span", { class: "dv-section-count" }, `${section.owned}/${section.total}`),
              progress(section.owned, section.total)))))
          : el("p", { class: "card muted" }, state.filter === "owned" ? "You haven't marked any dragons owned yet." : "Every section is complete."));
    } catch (error) {
      if (mine === token) setChildren(body, errorBox(error));
    }
  }

  root.append(el("div", { class: "dv-page" },
    searchBox({ placeholder: "Search all dragons", label: "Search all dragons", value: state.q, onInput: (q) => { state.q = q; load(); } }),
    filters,
    body,
    toast.node));
  drawFilters();
  await load();
  return () => toast.hide();
}
