// Settings → Sections: the features the owner gave you, each with a switch. Switching
// one off only hides it (its data stays); you can't turn on one you weren't given.
// The bottom bar shows here too; you can change it only if the owner allows it.
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { features, sections } from "../../js/section-registry.js";
import { setChildren, statusLine } from "./common.js";
import { barChoices, navPicker } from "./nav-picker.js";

export async function renderSections(root, { api, setTitle, setBack, refreshSession }) {
  setTitle("Sections");
  setBack("/settings", "Back to Settings");
  const list = el("div", { class: "st-feature-list" });
  const status = statusLine();
  const barCard = el("section", { class: "card st-form" });
  root.append(
    el("p", { class: "muted st-intro" }, "These are the features on your account. Switching one off only hides it: its data stays. Ask the hub's owner if you need something that isn't here."),
    list,
    status.node,
    el("h2", { class: "section-heading" }, "Bottom bar"),
    barCard
  );

  let data;
  try {
    data = await api.get("/api/settings/sections");
  } catch (error) {
    status.show(error.message, { error: true });
    return;
  }

  let picker = null;
  const isOn = (id) => data.features.find((f) => f.id === id)?.on;

  async function saveHidden(label) {
    try {
      data = await api.put("/api/settings/sections", { hidden: data.features.filter((f) => !f.on).map((f) => f.id) });
      await refreshSession?.();
      status.show(label);
    } catch (error) {
      status.show(error.message, { error: true });
      data = await api.get("/api/settings/sections").catch(() => data);
    }
    draw();
  }

  function toggle(feature, isPart, parentOff) {
    const entry = data.features.find((f) => f.id === feature.id);
    const box = el("input", { type: "checkbox", class: "st-toggle-box", checked: entry.on, disabled: parentOff });
    box.addEventListener("change", () => {
      entry.on = box.checked;
      saveHidden(`${feature.title} ${box.checked ? "is on" : "is hidden"}.`);
    });
    return el("label", { class: `st-toggle${isPart ? " st-toggle-part" : ""}` },
      isPart ? null : icon(feature.icon),
      el("span", { class: "st-toggle-text" },
        el("span", {}, feature.title),
        el("span", { class: "muted st-toggle-where" }, feature.description)),
      box);
  }

  function draw() {
    const given = new Set(data.features.map((f) => f.id));
    const cards = sections.filter((section) => given.has(section.id)).map((section) => {
      const parts = features.filter((f) => f.parent === section.id && given.has(f.id));
      const sectionOff = !isOn(section.id);
      return el("div", { class: "card st-feature-card" },
        toggle(section, false, false),
        parts.length ? el("div", { class: "st-parts" }, parts.map((part) => toggle(part, true, sectionOff))) : null);
    });
    setChildren(list, cards.length ? cards : el("p", { class: "card muted" }, "Only Home and Settings are on for your account so far."));
    drawBar();
  }

  function drawBar() {
    picker?.dispose();
    picker = null;
    const on = new Set(data.features.filter((f) => f.on).map((f) => f.id));
    const choices = barChoices(sections, on);
    if (!data.canReorder) {
      const titles = data.nav.map((id) => sections.find((s) => s.id === id)?.title).filter(Boolean);
      setChildren(barCard,
        el("p", { class: "st-hint" }, ["Home", ...titles, "More"].join(" · ")),
        el("p", { class: "muted st-hint" }, "The hub's owner sets your bottom bar."));
      return;
    }
    const save = el("button", { type: "submit", class: "button button-primary" }, "Save bottom bar");
    picker = navPicker({ choices, value: data.nav, onChange: () => { save.disabled = !picker.complete(); } });
    save.disabled = !picker.complete();
    const form = el("form", { class: "st-bar-form" },
      el("p", { class: "muted st-hint" }, "Pick 3 of your sections for the bar between Home and More. The rest are in More."),
      picker.node,
      save);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        data = await api.put("/api/settings/nav", { items: picker.value() });
        await refreshSession?.();
        status.show("Bottom bar saved.");
      } catch (error) {
        status.show(error.message, { error: true });
      }
      draw();
    });
    setChildren(barCard, form);
  }

  draw();
  return () => picker?.dispose();
}
