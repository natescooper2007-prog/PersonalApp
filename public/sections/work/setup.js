// Connect the Google Sheet: a preview of what setup changes, then one button.
// Once set up: sync status, Sync now, and a link to the sheet.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createToast, errorBox, loading, setChildren, syncedAgo } from "./common.js";

export async function render(root, { api, setTitle, setBack, navigate }) {
  setTitle("Google Sheet");
  setBack(BASE, "Back to Work");
  const toast = createToast();
  const page = el("div", { class: "wk-page" }, loading());
  root.append(page, toast.node);
  let busy = false;

  async function load() {
    let contacts;
    try {
      contacts = await api.get(`${API}/contacts`);
    } catch (error) {
      setChildren(page, errorBox(error));
      return;
    }
    const { sync } = contacts;
    if (!sync.configured) {
      setChildren(page, el("p", { class: "card" }, "No Google Sheet is connected. ", el("a", { href: "/settings/connections" }, "Add yours in Settings → Connections"), "."));
      return;
    }
    if (sync.setUp) return drawStatus(sync);
    let preview;
    try {
      preview = await api.get(`${API}/setup`);
    } catch (error) {
      setChildren(page, errorBox(error));
      return;
    }
    drawPreview(preview);
  }

  function drawStatus(sync) {
    setChildren(page,
      el("section", { class: "card wk-setup" },
        el("h2", { class: "wk-card-title" }, "Synced with your sheet"),
        el("p", { class: "muted" }, `Last sync ${syncedAgo(sync.lastSyncAt)}.`),
        sync.lastError ? el("p", { class: "form-error", role: "alert" }, sync.lastError) : null,
        el("p", { class: "muted wk-hint" }, "Changes in the app are written to the sheet right away. Changes in the sheet come in when you open Networking or tap Sync now. If both changed the same cell, the sheet wins. Rows are never deleted."),
        el("div", { class: "wk-row-buttons" },
          el("button", { type: "button", class: "button button-primary", disabled: busy, onclick: syncNow }, icon("sync"), "Sync now"),
          sync.sheetUrl ? el("a", { class: "button button-secondary", href: sync.sheetUrl, target: "_blank", rel: "noopener" }, icon("external"), "Open the sheet") : null)));
  }

  async function syncNow() {
    if (busy) return;
    busy = true;
    try {
      const result = await api.post(`${API}/sync`);
      toast.show(`Synced: ${result.summary.cellsWritten} cells written, ${result.summary.imported} new from the sheet.`);
    } catch (error) {
      toast.show(error.message, { error: true, ms: 8000 });
    } finally {
      busy = false;
      await load();
    }
  }

  function drawPreview(preview) {
    if (!preview.ready) {
      setChildren(page, el("section", { class: "card" },
        el("h2", { class: "wk-card-title" }, "The tab needs these columns"),
        el("p", {}, preview.missingColumns.join(", ")),
        el("p", { class: "muted" }, `Add them to the header row of “${preview.tab}” and come back.`)));
      return;
    }
    setChildren(page,
      el("section", { class: "card wk-setup" },
        el("h2", { class: "wk-card-title" }, `Set up “${preview.tab}”`),
        el("p", {}, `${preview.contacts} contacts will come into the app. Setting up will:`),
        el("ul", { class: "wk-list" },
          preview.columnsToAdd.length ? el("li", {}, `Add ${preview.columnsToAdd.map((name) => `“${name}”`).join(", ")} at the right of your columns.`) : null,
          el("li", {}, "Change the Stage dropdown to Prospects, To reach out, In conversation and Done."),
          el("li", {}, "Never delete or reorder rows.")),
        el("h3", { class: "wk-label" }, "Stage changes"),
        el("ul", { class: "wk-changes" }, preview.stageChanges.map((change) => el("li", {},
          el("span", { class: "wk-change-from" }, change.from),
          icon("arrow"),
          el("span", { class: "wk-change-to" }, change.to, change.tag ? el("span", { class: "wk-tag" }, change.tag) : null),
          el("span", { class: "wk-change-count" }, String(change.count))))),
        el("p", { class: "muted wk-hint" }, "The old stage is kept as a tag where the new stage alone would lose it. You can move anyone to any stage later."),
        el("button", { type: "button", class: "button button-primary", disabled: busy, onclick: runSetup }, "Set up the sheet")));
  }

  async function runSetup(event) {
    if (busy) return;
    busy = true;
    event.currentTarget.disabled = true;
    event.currentTarget.textContent = "Setting up…";
    try {
      const result = await api.post(`${API}/setup`);
      navigate(`${BASE}/contacts`);
      // The new page shows its own toast area; this one goes with the old page.
      void result;
    } catch (error) {
      busy = false;
      toast.show(error.message, { error: true, ms: 8000 });
      await load();
    }
  }

  await load();
  return () => toast.hide();
}
