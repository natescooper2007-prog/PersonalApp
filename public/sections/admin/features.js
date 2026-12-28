// Admin → Features: for each feature, "Only for selected users" and who has it.
// A feature for selected users only is never turned on by a preset, "Select all" or
// Copy from: tick it for each person on their page.
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { features, sections } from "../../js/section-registry.js";
import { setChildren, statusLine } from "../settings/common.js";

const API = "/api/admin/features";

export async function renderFeatures(root, { api, setTitle, setBack }) {
  setTitle("Features");
  setBack("/admin", "Back to Admin");
  const list = el("div", { class: "st-feature-list" });
  const status = statusLine();
  root.append(
    el("p", { class: "muted st-intro" }, "Who has each feature. Mark one “only for selected users” to keep it out of presets and “Select all”; give it to someone by ticking it on their page."),
    status.node,
    list);

  let data;
  try {
    data = await api.get(API);
  } catch (error) {
    status.show(error.message, { error: true });
    return;
  }

  function line(feature, part) {
    const entry = data.features.find((f) => f.id === feature.id);
    const box = el("input", { type: "checkbox", class: "st-toggle-box", checked: entry.restricted, "aria-label": `${feature.title}: only for selected users` });
    box.addEventListener("change", async () => {
      box.disabled = true;
      try {
        await api.put(`${API}/${encodeURIComponent(feature.id)}`, { restricted: box.checked });
        entry.restricted = box.checked;
        status.show(`${feature.title} is ${box.checked ? "only for selected users" : "for anyone you give it to"}.`);
      } catch (error) {
        box.checked = entry.restricted;
        status.show(error.message, { error: true });
      }
      box.disabled = false;
      draw();
    });
    const who = entry.users.map((user) => user.username);
    return el("label", { class: `st-toggle${part ? " st-toggle-part" : ""}` },
      part ? null : icon(feature.icon),
      el("span", { class: "st-toggle-text" },
        el("span", {}, feature.title, entry.restricted ? el("span", { class: "st-badge st-badge-lock" }, icon("lock"), "Selected users") : null),
        el("span", { class: "muted st-toggle-where" }, who.length ? `${who.length}: ${who.join(", ")}` : "Nobody")),
      el("span", { class: "st-toggle-side" }, el("span", { class: "muted st-toggle-where" }, "Only selected"), box));
  }

  function draw() {
    setChildren(list, sections.filter((section) => !section.system).map((section) => el("div", { class: "card st-feature-card" },
      line(section, false),
      el("div", { class: "st-parts" }, features.filter((f) => f.parent === section.id && !f.base).map((part) => line(part, true))))));
  }
  draw();
}
