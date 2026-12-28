// Event & settings: the current event (from the wiki's list, typed, or none),
// the checklist Google Sheet (column A ticked for owned dragons), and Refresh
// from wiki with the last import's report.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createToast, errorBox, loading, setChildren, shortDate } from "./common.js";

function reportView(run) {
  if (!run) return el("p", { class: "muted" }, "Never imported.");
  const when = new Date(run.finished_at || run.started_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  if (run.status === "failed") return el("p", { class: "form-error" }, `Last refresh failed (${when}): ${run.error}`);
  const report = run.report || {};
  const items = [];
  const counts = report.counts || {};
  items.push(`${counts.dragons ?? 0} dragons, ${counts.sections ?? 0} sections${counts.hints !== undefined ? `, ${counts.hints} breeding hints, ${counts.events} event${counts.events === 1 ? "" : "s"}` : ""}.`);
  if (report.seededFromSheet) items.push(`The wiki couldn't be reached (${report.wikiError}), so sections came from your Dragonarium sheet.`);
  if (report.newDragons?.length) items.push(`New: ${report.newDragons.join(", ")}.`);
  if (report.noLongerOnWiki?.length) items.push(`No longer on the wiki (kept): ${report.noLongerOnWiki.join(", ")}.`);
  const sheet = report.sheet;
  if (sheet) {
    const diffs = sheet.sections.map((entry) => [
      entry.section,
      entry.onlyInWiki.length ? ` on the wiki but not your sheet: ${entry.onlyInWiki.join(", ")}.` : "",
      entry.onlyInSheet.length ? ` in your sheet but not the wiki: ${entry.onlyInSheet.join(", ")}.` : "",
      entry.orderDiffers ? " order differs." : "",
      entry.categorySheet ? ` category ${entry.categorySheet} vs ${entry.categoryWiki}.` : ""
    ].join(""));
    if (sheet.sectionsOnlyInSheet.length) diffs.push(`Sections only in your sheet: ${sheet.sectionsOnlyInSheet.join(", ")}.`);
    if (sheet.sectionsOnlyInWiki.length) diffs.push(`Sections only on the wiki: ${sheet.sectionsOnlyInWiki.join(", ")}.`);
    if (sheet.sectionOrderDiffers) diffs.push("The section order differs.");
    items.push(diffs.length ? el("span", {}, "Your sheet vs the wiki:", el("ul", {}, diffs.map((line) => el("li", {}, line)))) : "Your Dragonarium sheet matches the wiki.");
  }
  if (report.unmatchedNames?.length) items.push(`Names the wiki uses that match no dragon (left out): ${report.unmatchedNames.map((entry) => `${entry.name} (${entry.where})`).join(", ")}.`);
  const sectionFixes = report.sectionFixes;
  if (sectionFixes?.applied?.length) items.push(`Your section fixes: ${sectionFixes.applied.map((entry) => `${entry.dragon} in ${entry.section}`).join(", ")}.`);
  if (sectionFixes?.alreadyOnWiki?.length) items.push(`Section fixes the wiki now has itself (can be removed): ${sectionFixes.alreadyOnWiki.map((entry) => `${entry.dragon} in ${entry.section}`).join(", ")}.`);
  if (sectionFixes?.unknown?.length) items.push(`Section fixes that don't match a dragon or section: ${sectionFixes.unknown.map((entry) => `${entry.dragon} in ${entry.section}`).join(", ")}.`);
  if (report.nameFixesApplied?.length) items.push(`${report.nameFixesApplied.length} reviewed name fixes applied.`);
  if (report.nameFixesUnused?.length) items.push(`Name fixes no longer needed: ${report.nameFixesUnused.join(", ")}.`);
  if (report.wikiPages?.missing?.length) items.push(`No wiki page found for: ${report.wikiPages.missing.join(", ")} (they link to a wiki search).`);
  return el("div", { class: "dv-report" },
    el("p", {}, `Last refresh: ${when}${run.source === "csv" ? " (from your sheet)" : ""}.`),
    el("details", {}, el("summary", {}, "Import report"), el("ul", {}, items.map((item) => el("li", {}, item)))));
}

const when = (value) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function nameList(summary, names) {
  return el("details", { class: "dv-sheet-list" }, el("summary", {}, summary), el("p", { class: "dv-hint" }, names.join(", ")));
}

function unmatchedList(unmatched) {
  if (!unmatched?.length) return null;
  return el("details", { class: "dv-sheet-list" },
    el("summary", {}, `${plural(unmatched.length, "name")} in the sheet match no dragon (left alone)`),
    el("ul", {}, unmatched.map((entry) => el("li", {}, `${entry.name}: ${entry.places.join(", ")}${entry.count > entry.places.length ? `, +${entry.count - entry.places.length} more` : ""}`))));
}

// The checklist sheet card: preview and confirm the first sync, then sync any time
// (changes to owned dragons sync on their own); Import from sheet adds, never removes.
function createSheetCard(api, toast) {
  const node = el("section", { class: "card dv-sheet-card", "aria-labelledby": "dv-sheet-title" });
  const state = { info: null, error: null, busy: false, preview: null, importPreview: null };

  async function load() {
    try {
      state.info = await api.get(`${API}/checklist`);
      state.error = null;
    } catch (error) {
      state.error = error;
    }
    draw();
  }

  async function run(work) {
    if (state.busy) return;
    state.busy = true;
    draw();
    try {
      await work();
    } catch (error) {
      toast.show(error.message, { error: true, ms: 8000 });
      await load();
    } finally {
      state.busy = false;
      draw();
    }
  }

  const preview = () => run(async () => { state.preview = await api.post(`${API}/checklist/preview`); });
  const sync = (confirm) => run(async () => {
    const result = await api.post(`${API}/checklist/sync`, confirm ? { confirm: true } : {});
    state.preview = null;
    await load();
    toast.show(result.check + result.uncheck
      ? `Checklist synced: ticked ${result.check}, unticked ${result.uncheck}.`
      : "Checklist already up to date.");
  });
  const importPreview = () => run(async () => {
    const result = await api.post(`${API}/checklist/import/preview`);
    if (!result.dragons.length) toast.show("No ticked dragons in the sheet that you don't own already.");
    else state.importPreview = result;
  });
  const importApply = () => run(async () => {
    const result = await api.post(`${API}/checklist/import`, { dragonIds: state.importPreview.dragons.map((dragon) => dragon.id) });
    state.importPreview = null;
    await load();
    toast.show(result.added.length ? `Marked ${plural(result.added.length, "dragon")} as owned.` : "Nothing new to mark as owned.");
  });

  function previewBox() {
    const p = state.preview;
    return el("div", { class: "dv-sheet-preview", role: "status" },
      el("p", {}, el("strong", {}, `Will check ${p.check}, uncheck ${p.uncheck}, unmatched ${p.unmatched.length}.`)),
      el("p", { class: "muted dv-hint" }, `${p.rows} dragon rows on ${plural(p.tabs, "tab")}, ${plural(p.dragons, "dragon")}. Only column A (“1”) changes.${p.skippedTabs.length ? ` Not touched: ${p.skippedTabs.join(", ")}.` : ""}`),
      p.checkDragons.length ? nameList(`Check: ${plural(p.checkDragons.length, "dragon")}`, p.checkDragons) : null,
      p.uncheckDragons.length ? nameList(`Uncheck: ${plural(p.uncheckDragons.length, "dragon")}`, p.uncheckDragons) : null,
      unmatchedList(p.unmatched),
      el("div", { class: "dv-sheet-actions" },
        el("button", { type: "button", class: "button button-primary", disabled: state.busy, onclick: () => sync(true) }, "Apply"),
        el("button", { type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => { state.preview = null; draw(); } }, "Cancel")));
  }

  function importBox() {
    const { dragons } = state.importPreview;
    return el("div", { class: "dv-sheet-preview", role: "status" },
      el("p", {}, el("strong", {}, `Mark ${plural(dragons.length, "dragon")} as owned?`)),
      el("p", { class: "dv-hint" }, dragons.map((dragon) => dragon.name).join(", ")),
      el("p", { class: "muted dv-hint" }, "They're ticked in column A of the sheet. Nothing you own is removed."),
      el("div", { class: "dv-sheet-actions" },
        el("button", { type: "button", class: "button button-primary", disabled: state.busy, onclick: importApply }, "Mark as owned"),
        el("button", { type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => { state.importPreview = null; draw(); } }, "Cancel")));
  }

  function draw() {
    const info = state.info;
    const title = el("h2", { id: "dv-sheet-title", class: "dv-card-title" }, "Checklist sheet");
    if (state.error) return setChildren(node, title, errorBox(state.error));
    if (!info) return setChildren(node, title, loading());
    const intro = el("p", { class: "muted dv-hint" }, "Ticks column A (“1”) of your DragonVale Event Checklist for every dragon you own and unticks the rest, on every tab a dragon appears. Nothing else in the sheet changes.");
    if (!info.configured) {
      return setChildren(node, title, intro, el("p", { class: "dv-hint" }, "Not connected. ", el("a", { href: "/settings/connections" }, "Add your checklist sheet in Settings → Connections"), "."));
    }
    const last = info.lastResult;
    const status = info.confirmedAt
      ? el("p", { class: "dv-hint" }, info.lastSyncAt ? `Last sync ${when(info.lastSyncAt)}. Changes to your dragons sync a few seconds later.` : "Synced.")
      : el("p", { class: "dv-hint" }, "Not synced yet. The first sync shows what it will change and writes only after you apply it.");
    setChildren(node, title, intro, status,
      info.lastError ? el("p", { class: "form-error", role: "alert" }, info.lastError) : null,
      !state.preview && last ? unmatchedList(last.unmatched) : null,
      state.preview ? previewBox()
        : el("button", { type: "button", class: "button button-primary dv-wide", disabled: state.busy, onclick: info.confirmedAt ? () => sync(false) : preview },
          icon("sync"), state.busy ? "Working…" : info.confirmedAt ? "Sync to checklist sheet" : "Preview sync"),
      state.importPreview ? importBox()
        : el("button", { type: "button", class: "button button-secondary dv-wide", disabled: state.busy, onclick: importPreview },
          icon("download"), "Import from sheet"),
      el("p", { class: "muted dv-hint" }, `Import from sheet marks dragons owned that are ticked in column A but not in the app.${info.confirmedAt ? "" : " If you ticked boxes by hand, import before the first sync: the sync unticks dragons you don't own."}${info.importedAt ? ` Last import ${when(info.importedAt)}.` : ""}`),
      info.sheetUrl ? el("a", { class: "dv-sheet-link", href: info.sheetUrl, target: "_blank", rel: "noopener noreferrer" }, "Open the sheet") : null);
  }

  draw();
  load();
  return node;
}

export async function render(root, { api, setTitle, setBack, has = () => true }) {
  setTitle("Event & settings");
  setBack(BASE, "Back to DragonVale");
  const toast = createToast();
  const page = el("div", { class: "dv-page dv-settings" }, loading());
  root.append(page, toast.node);
  const state = { data: null, busy: false, refreshing: false };
  // The checklist sheet is its own feature: no card (and no sheet calls) while it's off.
  const sheetCard = has("dragonvale.checklist") ? createSheetCard(api, toast) : null;

  async function load() {
    try {
      state.data = await api.get(`${API}/settings`);
      draw();
    } catch (error) {
      setChildren(page, errorBox(error));
    }
  }

  async function setEvent(body, message) {
    if (state.busy) return;
    state.busy = true;
    draw();
    try {
      const { event } = await api.put(`${API}/event`, body);
      state.data.event = event;
      toast.show(message(event));
    } catch (error) {
      toast.show(error.message, { error: true });
    } finally {
      state.busy = false;
      draw();
    }
  }

  async function refresh() {
    if (state.refreshing) return;
    state.refreshing = true;
    draw();
    try {
      const result = await api.post(`${API}/refresh`);
      state.refreshing = false;
      await load();
      toast.show(result.source === "csv" ? "The wiki couldn't be reached; sections came from your sheet." : "Refreshed from the wiki.");
    } catch (error) {
      toast.show(error.message, { error: true, ms: 8000 });
      state.refreshing = false;
      draw();
    }
  }

  function draw() {
    const { event, events, lastImport, dragons } = state.data;
    const custom = el("input", { type: "text", class: "form-control", maxlength: "120", placeholder: "Event name", "aria-label": "Type an event name", value: event?.custom ? event.name : "" });
    const customForm = el("form", { class: "dv-custom-event" }, custom,
      el("button", { type: "submit", class: "button button-secondary", disabled: state.busy }, "Set"));
    customForm.addEventListener("submit", (submit) => {
      submit.preventDefault();
      setEvent({ name: custom.value }, (next) => `Current event: ${next.name}.`);
    });
    const option = (id, label, detail, selected, onPick) => el("li", {},
      el("button", { type: "button", class: `dv-choice${selected ? " is-selected" : ""}`, "aria-pressed": String(selected), disabled: state.busy, onclick: onPick },
        el("span", { class: "dv-choice-mark", "aria-hidden": "true" }, selected ? icon("check") : null),
        el("span", { class: "dv-choice-copy" }, el("span", {}, label), detail ? el("span", { class: "muted dv-choice-detail" }, detail) : null)));

    setChildren(page,
      el("section", { class: "card dv-event-card", "aria-labelledby": "dv-event-title" },
        el("h2", { id: "dv-event-title", class: "dv-card-title" }, "Current event"),
        el("p", { class: "muted dv-hint" }, "Stays until you change it. Its dragons count as available everywhere, and limited dragons you add to the breeding list are filed under it."),
        el("ul", { class: "dv-choices" },
          option("none", "No event", "Only permanent combos show", !event, () => setEvent({ none: true }, () => "No event set.")),
          events.map((entry) => option(entry.id, entry.name,
            [entry.isCurrent ? "On the wiki now" : "Past event", entry.endsOn ? `ends ${shortDate(entry.endsOn)}` : null].filter(Boolean).join(" · "),
            event && !event.custom && event.id === entry.id,
            () => setEvent({ eventId: entry.id }, (next) => `Current event: ${next.name}.`)))),
        el("p", { class: "dv-field-label" }, "Or type one that isn't listed"),
        customForm,
        event?.custom ? el("p", { class: "muted dv-hint" }, "The app doesn't know a typed event's dragons, so limited dragons show “availability unsure”.") : null),

      sheetCard,

      el("section", { class: "card dv-refresh-card", "aria-labelledby": "dv-refresh-title" },
        el("h2", { id: "dv-refresh-title", class: "dv-card-title" }, "Dragon database"),
        el("p", { class: "muted dv-hint" }, `${dragons} dragons from the DragonVale wiki's data files: names, sections, elements, rarity, availability and breeding requirements. Pictures and details stay on the wiki.`),
        el("button", { type: "button", class: "button button-primary dv-wide", disabled: state.refreshing || state.data.refreshing, onclick: refresh },
          icon("sync"), state.refreshing ? "Refreshing… (this takes a little while)" : "Refresh from wiki"),
        reportView(lastImport)),
      el("a", { class: "button button-secondary dv-wide", href: BASE }, "Back to DragonVale"));
  }

  await load();
  return () => toast.hide();
}
