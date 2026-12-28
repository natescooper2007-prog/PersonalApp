// Admin → one person: which features they get (grouped by section, "Select all" per
// section), their bottom bar, whether they may reorder it, presets, and the account
// actions (Claude cap, disable, delete). Saved changes apply on their next page load.
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { features, sections } from "../../js/section-registry.js";
import { field, input, setChildren, statusLine } from "../settings/common.js";
import { barChoices, navPicker } from "../settings/nav-picker.js";

const API = "/api/admin";
const CONNECTION_NAMES = {
  brightspace: "Brightspace feed",
  google_calendar: "Google Calendar",
  email_intake: "Gmail token",
  garmin: "Garmin key",
  recipe_site: "recipe site",
  work_sheet: "Work sheet",
  portfolio: "portfolio",
  dragonvale_sheet: "DragonVale sheet"
};
const SIZE = 3;

const choosable = features.filter((f) => !f.system && !f.base);
const partsOf = (id) => features.filter((f) => f.parent === id);

export async function renderUser(root, { api, setTitle, setBack, navigate }, id) {
  setBack("/admin", "Back to Admin");
  setTitle("Account");
  const view = el("div", { class: "st-admin" });
  const status = statusLine();
  root.append(view);

  let account;
  let admin;
  try {
    [account, admin] = await Promise.all([api.get(`${API}/users/${id}/features`), api.get(API)]);
  } catch (error) {
    root.append(el("p", { class: "view-error", role: "alert" }, error.message));
    return undefined;
  }
  setTitle(account.user.username);

  let ticked = new Set(account.features);
  let canReorder = account.canReorder;
  let saved = JSON.stringify([[...ticked].sort(), account.nav, canReorder]);
  let confirming = null; // "disable" | "delete"
  const hidden = () => new Set(account.hidden);
  const restricted = () => new Set(account.restricted);
  const me = account.user.id === admin.me;
  const person = () => admin.users.find((user) => user.id === account.user.id);

  // ---- Bottom bar: the ticked sections they haven't hidden ----
  const onForThem = () => new Set([...ticked].filter((f) => !hidden().has(f)));
  const fill = (value, choices) => {
    const ids = choices.map((choice) => choice.id);
    const out = value.filter((v) => ids.includes(v));
    for (const v of ids) if (out.length < Math.min(SIZE, ids.length) && !out.includes(v)) out.push(v);
    return out;
  };
  const saveButton = el("button", { type: "submit", class: "button button-primary" }, "Save");
  const unsaved = el("p", { class: "muted st-hint st-unsaved" });
  const picker = navPicker({ choices: barChoices(sections, onForThem()), value: account.nav, onChange: refreshState });
  const reorderBox = el("input", { type: "checkbox", class: "st-toggle-box", checked: canReorder });
  reorderBox.addEventListener("change", () => { canReorder = reorderBox.checked; refreshState(); });

  function refreshState() {
    const current = JSON.stringify([[...ticked].sort(), picker.value(), canReorder]);
    const dirty = current !== saved;
    saveButton.disabled = !dirty || !picker.complete();
    unsaved.textContent = !picker.complete() ? "Finish the bottom bar to save." : dirty ? "Unsaved changes." : "Saved.";
  }

  function retick(next) {
    ticked = new Set(next);
    const choices = barChoices(sections, onForThem());
    picker.setChoices(choices, fill(picker.value(), choices));
    drawChecklist();
    refreshState();
  }

  // ---- Checklist ----
  const checklist = el("div", { class: "st-feature-list" });

  function badges(feature) {
    return [
      restricted().has(feature.id) ? el("span", { class: "st-badge st-badge-lock" }, icon("lock"), "Selected users only") : null,
      hidden().has(feature.id) ? el("span", { class: "st-badge" }, icon("eye"), "Hidden by them") : null,
      feature.claude?.length ? el("span", { class: "st-badge" }, icon("sparkle"), "Claude") : null,
      ...(feature.connections || []).map((kind) => el("span", { class: "st-badge" }, icon("link"), `Needs ${CONNECTION_NAMES[kind] || kind}`))
    ].filter(Boolean);
  }

  function row(feature, { part = false, locked = false, checked, onChange }) {
    const box = el("input", { type: "checkbox", class: "st-toggle-box", checked, disabled: locked });
    box.addEventListener("change", () => onChange(box.checked));
    return el("label", { class: `st-toggle${part ? " st-toggle-part" : ""}` },
      part ? null : icon(feature.icon),
      el("span", { class: "st-toggle-text" },
        el("span", {}, feature.title),
        el("span", { class: "muted st-toggle-where" }, locked ? `Always with ${sections.find((s) => s.id === feature.parent)?.title}. ${feature.description}` : feature.description),
        el("span", { class: "st-badges" }, badges(feature))),
      box);
  }

  function drawChecklist() {
    setChildren(checklist, sections.filter((section) => !section.system).map((section) => {
      const parts = partsOf(section.id);
      const optional = parts.filter((p) => !p.base);
      const sectionOn = ticked.has(section.id);
      const allOn = sectionOn && optional.every((p) => ticked.has(p.id) || restricted().has(p.id));
      const selectAll = optional.length
        ? el("button", {
          type: "button",
          class: "button button-secondary st-small st-select-all",
          onclick: () => {
            const next = new Set(ticked);
            if (allOn) {
              next.delete(section.id);
              for (const p of optional) next.delete(p.id);
            } else {
              next.add(section.id);
              // Restricted parts are only ever ticked one by one.
              for (const p of optional) if (!restricted().has(p.id)) next.add(p.id);
            }
            retick(next);
          }
        }, allOn ? "Clear section" : "Select all")
        : null;
      return el("div", { class: "card st-feature-card" },
        el("div", { class: "st-feature-head" },
          row(section, {
            checked: sectionOn,
            onChange: (on) => {
              const next = new Set(ticked);
              if (on) next.add(section.id);
              else {
                next.delete(section.id);
                for (const p of optional) next.delete(p.id);
              }
              retick(next);
            }
          }),
          selectAll),
        parts.length ? el("div", { class: "st-parts" }, parts.map((part) => row(part, {
          part: true,
          locked: part.base || !sectionOn,
          checked: part.base ? sectionOn : ticked.has(part.id),
          onChange: (on) => {
            const next = new Set(ticked);
            if (on) next.add(part.id);
            else next.delete(part.id);
            retick(next);
          }
        }))) : null);
    }));
  }

  // ---- Presets ----
  async function preset(name, from) {
    try {
      const result = await api.post(`${API}/users/${id}/features/preset`, { preset: name, from, current: [...ticked] });
      retick(result.features);
      status.show(`${name === "copy" ? "Copied" : "Preset applied"}. Check the list, then Save.`);
    } catch (error) {
      status.show(error.message, { error: true });
    }
  }

  function presetsCard() {
    const others = admin.users.filter((user) => user.id !== account.user.id);
    const from = el("select", { class: "form-control", "aria-label": "Account to copy from" },
      el("option", { value: "" }, "Copy from…"),
      others.map((user) => el("option", { value: user.id }, user.username)));
    from.addEventListener("change", () => {
      if (from.value) preset("copy", from.value);
      from.value = "";
    });
    return el("section", { class: "card st-form" },
      el("h2", { class: "st-card-title" }, "Quick presets"),
      el("p", { class: "muted st-hint" }, "Fills the list below; nothing changes until you Save. Features for selected users only are left as they are."),
      el("div", { class: "st-presets" },
        el("button", { type: "button", class: "button button-secondary", onclick: () => preset("student") }, "Student"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => preset("everything") }, "Everything"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => preset("none") }, "None")),
      others.length ? from : null);
  }

  // ---- Save ----
  const form = el("form", { class: "st-feature-form" });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    saveButton.disabled = true;
    try {
      account = await api.put(`${API}/users/${id}/features`, { features: [...ticked], nav: picker.value(), canReorder });
      ticked = new Set(account.features);
      canReorder = account.canReorder;
      picker.setChoices(barChoices(sections, onForThem()), account.nav);
      saved = JSON.stringify([[...ticked].sort(), account.nav, canReorder]);
      admin = await api.get(API).catch(() => admin);
      status.show(`Saved. ${me ? "Reload" : `${account.user.username} sees it on their next page load`}.`);
    } catch (error) {
      status.show(error.message, { error: true });
    }
    drawChecklist();
    refreshState();
  });

  // ---- Account actions ----
  const actions = el("section", { class: "card st-form" });
  async function act(request, message, after) {
    try {
      admin = await request();
      confirming = null;
      status.show(message);
      after?.();
    } catch (error) {
      status.show(error.message, { error: true });
    }
    drawActions();
  }
  function drawActions() {
    const user = person();
    if (!user) return setChildren(actions, el("p", { class: "muted" }, "This account was deleted."));
    const capInput = input({ type: "number", min: "0", max: "100000", inputmode: "numeric", value: user.capCustom ? String(user.cap) : "", placeholder: `Default (${user.role === "owner" ? 1000 : admin.defaultCap})` });
    const typed = input({ type: "text", autocapitalize: "none", placeholder: user.username });
    const capForm = el("form", { class: "st-cap-form" },
      field("Monthly Claude cap", capInput, `Used ${user.used} of ${user.cap} this month. Empty = the default.`),
      el("button", { type: "submit", class: "button button-secondary" }, "Save cap"));
    capForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = capInput.value.trim();
      act(() => api.put(`${API}/users/${user.id}/cap`, { cap: value === "" ? null : Number(value) }), `Cap saved for ${user.username}.`);
    });
    const deleteForm = el("form", { class: "st-delete-form" },
      field(`Type ${user.username} to delete their account and all their data`, typed),
      el("button", { type: "submit", class: "button button-danger" }, icon("trash"), el("span", {}, "Delete forever")));
    deleteForm.addEventListener("submit", (event) => {
      event.preventDefault();
      act(() => api.post(`${API}/users/${user.id}/delete`, { confirm: typed.value.trim() }),
        `${user.username} and all their data were deleted.`, () => navigate("/admin"));
    });
    setChildren(actions,
      el("h2", { class: "st-card-title" }, "Account"),
      capForm,
      me ? el("p", { class: "muted st-hint" }, "Change your own password or delete your account in Settings → Account.") : el("div", { class: "st-actions" },
        user.disabled
          ? el("button", { type: "button", class: "button button-secondary", onclick: () => act(() => api.post(`${API}/users/${user.id}/enable`), `${user.username} can log in again.`) }, "Enable")
          : el("button", {
            type: "button",
            class: "button button-secondary",
            onclick: () => {
              if (confirming !== "disable") { confirming = "disable"; return drawActions(); }
              return act(() => api.post(`${API}/users/${user.id}/disable`), `${user.username} is disabled and logged out.`);
            }
          }, confirming === "disable" ? "Tap again to disable" : "Disable"),
        confirming === "delete" ? null : el("button", {
          type: "button",
          class: "button button-secondary st-remove",
          onclick: () => { confirming = "delete"; drawActions(); }
        }, "Delete…")),
      !me && confirming === "delete" ? deleteForm : null);
  }

  drawChecklist();
  drawActions();
  form.append(
    el("h2", { class: "section-heading" }, "Features"),
    checklist,
    el("h2", { class: "section-heading" }, "Bottom bar"),
    el("section", { class: "card st-form" },
      el("p", { class: "muted st-hint" }, "Home is always first and More last. Pick 3 of their sections for in between; the rest are in More."),
      picker.node,
      el("label", { class: "st-toggle st-toggle-flat" },
        el("span", { class: "st-toggle-text" },
          el("span", {}, `Let ${me ? "me" : account.user.username} reorder these`),
          el("span", { class: "muted st-toggle-where" }, "In Settings → Sections, among their own sections.")),
        reorderBox)),
    el("div", { class: "st-save-bar" }, unsaved, saveButton));
  view.append(
    el("p", { class: "muted st-intro" }, `${account.user.role === "owner" ? "Owner" : "Member"}. Changes apply on ${me ? "your" : "their"} next page load.`),
    presetsCard(),
    form,
    status.node,
    actions);
  refreshState();
  return () => picker.dispose();
}
