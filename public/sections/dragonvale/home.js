// DragonVale home: one tile per area.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, errorBox, loading, setChildren } from "./common.js";

function tile({ href, iconName, title, detail }) {
  return el("a", { class: "dv-tile", href },
    el("span", { class: "dv-tile-icon" }, icon(iconName)),
    el("span", { class: "dv-tile-title" }, title),
    el("span", { class: "dv-tile-detail" }, detail));
}

export async function render(root, { api, has = () => true }) {
  // One tile per DragonVale feature that's on for this person.
  const on = (id) => has(`dragonvale.${id}`);
  const page = el("div", { class: "dv-page" }, loading());
  root.append(page);
  let data;
  try {
    data = await api.get(`${API}/home`);
  } catch (error) {
    setChildren(page, errorBox(error));
    return;
  }
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  setChildren(page,
    !data.imported
      ? el("div", { class: "card dv-notice" },
        el("p", {}, "No dragons yet. Import them from the DragonVale wiki in Event & settings."),
        el("a", { class: "button button-primary", href: `${BASE}/settings` }, "Go to settings"))
      : null,
    data.event ? el("p", { class: "dv-event-line" }, icon("sparkle"), "Event: ", el("strong", {}, data.event.name)) : null,
    el("nav", { class: "dv-tiles", "aria-label": "DragonVale" },
      on("dragonarium") && tile({ href: `${BASE}/dragonarium`, iconName: "book", title: "Dragonarium", detail: `${data.owned} of ${data.total} owned` }),
      on("breeding") && tile({ href: `${BASE}/breeding`, iconName: "egg", title: "Breeding", detail: data.breeding ? plural(data.breeding, "combo") + " on your list" : "Your list is empty" }),
      on("rift") && tile({ href: `${BASE}/rift`, iconName: "rift", title: "Rift breeding", detail: plural(data.rift, "rift dragon") }),
      on("pathways") && tile({ href: `${BASE}/pathways`, iconName: "path", title: "Pathways", detail: "What to breed first" }),
      on("available") && tile({ href: `${BASE}/available`, iconName: "sparkle", title: "Available now", detail: `${data.available} you can breed` }),
      tile({ href: `${BASE}/settings`, iconName: "settings", title: "Event & settings", detail: data.event ? data.event.name : "No event" })
    )
  );
}
