// Dragonarium tiles: tap a tile to mark it owned (or not), ⓘ opens the dragon,
// the star makes it a favorite.
// Every toggle shows an Undo toast so a mistap is one tap to fix.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, availabilityTag, badge, starButton } from "./common.js";

export function dragonGrid({ api, dragons, toast, sectionId = null, onOwnedChange = () => {}, showSections = false }) {
  const grid = el("ul", { class: "dv-grid" });
  const query = sectionId ? `?section=${sectionId}` : "";

  for (const dragon of dragons) {
    const check = el("span", { class: "dv-card-check", "aria-hidden": "true" }, icon("check"));
    const main = el("button", { type: "button", class: "dv-card-main", "aria-pressed": String(dragon.owned) },
      badge(dragon),
      el("span", { class: "dv-card-name" }, dragon.name),
      showSections && dragon.sections ? el("span", { class: "dv-card-sections" }, dragon.sections.join(", ")) : null,
      availabilityTag(dragon.availability, { short: true }),
      el("span", { class: "dv-sr-only" }, dragon.availability.state === "unavailable" ? " (not available now)" : ""),
      check);
    const info = el("a", { class: "dv-card-info", href: `${BASE}/dragon/${dragon.id}${query}`, "aria-label": `${dragon.name} details` }, icon("info"));
    const star = starButton(api, dragon, { toast, className: "dv-card-star" });
    const card = el("li", { class: `dv-card is-${dragon.availability.state}` }, main, info, star);

    const paint = () => {
      card.classList.toggle("is-owned", dragon.owned);
      main.setAttribute("aria-pressed", String(dragon.owned));
    };
    paint();

    async function setOwned(owned, { undo = false } = {}) {
      const before = dragon.owned;
      dragon.owned = owned;
      paint();
      onOwnedChange(owned ? 1 : -1);
      try {
        await api.put(`${API}/owned/${dragon.id}`, { owned });
        if (undo) toast.show(`Undone: ${dragon.name} is ${owned ? "owned" : "not owned"}.`, { ms: 2500 });
        else toast.show(owned ? `${dragon.name} marked owned.` : `${dragon.name} marked not owned.`, {
          actionLabel: "Undo",
          onAction: () => setOwned(before, { undo: true })
        });
      } catch (error) {
        dragon.owned = before;
        paint();
        onOwnedChange(owned ? -1 : 1);
        toast.show(error.message, { error: true });
      }
    }
    main.addEventListener("click", () => setOwned(!dragon.owned));
    grid.append(card);
  }
  return grid;
}
