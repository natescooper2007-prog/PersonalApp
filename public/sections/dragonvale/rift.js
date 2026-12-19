// Rift breeding: rift-only dragons grouped by the alignment each needs, every
// group shown in one scrolling list; no-alignment dragons last.
import { el } from "../../js/ui.js";
import { API, BASE, availabilityTag, dragonLink, errorBox, loading, ownedChip, setChildren } from "./common.js";

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Rift breeding");
  setBack(BASE, "Back to DragonVale");
  const page = el("div", { class: "dv-page" }, loading());
  root.append(page);
  try {
    const { groups } = await api.get(`${API}/rift`);
    const total = groups.reduce((sum, group) => sum + group.dragons.length, 0);
    const owned = groups.reduce((sum, group) => sum + group.dragons.filter((dragon) => dragon.owned).length, 0);
    setChildren(page,
      el("p", { class: "muted dv-hint" }, `${total} dragons bred only in the Rift · ${owned} owned. The wiki lists a required alignment for only some of them.`),
      groups.length
        ? el("nav", { class: "dv-jump", "aria-label": "Alignments" }, groups.map((group, index) =>
          el("a", { class: "chip dv-chip-link", href: `#dv-rift-${index}` }, `${group.alignment} (${group.dragons.length})`)))
        : el("p", { class: "card muted" }, "No rift dragons yet. Refresh from the wiki in Event & settings."),
      groups.map((group, index) => el("section", { class: "dv-rift-group", id: `dv-rift-${index}`, "aria-label": group.alignment },
        el("h2", { class: "section-heading" }, `${group.alignment === "No specific alignment" ? group.alignment : `${group.alignment} alignment`} · ${group.dragons.length}`),
        el("ul", { class: "card dv-link-list" }, group.dragons.map((dragon) => el("li", { class: `is-${dragon.availability.state}` },
          dragonLink(dragon, {
            meta: dragon.elements.join(", "),
            trailing: el("span", { class: "dv-row-tags" }, dragon.owned ? ownedChip() : null, availabilityTag(dragon.availability, { short: true }))
          })))))));
  } catch (error) {
    setChildren(page, errorBox(error));
  }
}
