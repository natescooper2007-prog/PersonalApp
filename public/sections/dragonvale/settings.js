// Event & settings: the current event (from the wiki's list, typed, or none)
// and Refresh from wiki with the last import's report.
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

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Event & settings");
  setBack(BASE, "Back to DragonVale");
  const toast = createToast();
  const page = el("div", { class: "dv-page dv-settings" }, loading());
  root.append(page, toast.node);
  const state = { data: null, busy: false, refreshing: false };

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
