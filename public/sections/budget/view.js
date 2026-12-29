// Budget: a month at a time.
//   /budget            month picker, Necessary vs Unnecessary, categories (tap to expand),
//                      Check these, Conflicts, To classify (by merchant), Excluded
//   /budget/rules      merchant rules and categories
//   /budget/bootstrap  learn rules from the sheet's hand-filled month tab (report, then Save)
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { categoryForm, loadStylesheet, money, reasonLabel, setChildren, shortDate, statusLine } from "./common.js";

const API = "/api/budget";

export async function render(root, ctx) {
  await loadStylesheet();
  const subpath = (ctx.subpath || "").replace(/\/$/, "");
  if (subpath === "/rules") {
    const { renderRules } = await import("./rules.js");
    return renderRules(root, ctx);
  }
  if (subpath === "/bootstrap") {
    const { renderBootstrap } = await import("./bootstrap.js");
    return renderBootstrap(root, ctx);
  }
  if (subpath) {
    ctx.navigate("/budget", { replace: true });
    return undefined;
  }
  return renderMonth(root, ctx);
}

const monthName = (month) => {
  const [y, m] = month.split("-").map(Number);
  return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, 1)));
};

async function renderMonth(root, { api, navigate }) {
  const page = el("div", { class: "bg-page" });
  root.replaceChildren(page);
  const status = statusLine();
  const panel = el("div", { class: "bg-panel" });
  const body = el("div", { class: "bg-body" });
  let month = null;
  let data = null;
  let accountFilter = ""; // "" = all accounts
  let uploadAccount = null; // the account the next file is uploaded to
  let uploadOpen = false;
  const open = new Set(); // expanded categories and rows, kept across redraws

  async function load(nextMonth = month) {
    try {
      const query = new URLSearchParams();
      if (nextMonth) query.set("month", nextMonth);
      if (accountFilter) query.set("account", accountFilter);
      const search = query.toString();
      data = await api.get(`${API}${search ? `?${search}` : ""}`);
      month = data.month;
      if (!data.accounts.some((a) => a.id === uploadAccount)) uploadAccount = data.accounts[0]?.id || null;
      draw();
    } catch (error) {
      status.show(error.message, { error: true });
    }
  }

  async function act(request, success) {
    status.show("Saving…");
    try {
      const result = await request();
      await load();
      status.show(typeof success === "function" ? success(result) : success || "Saved.");
      return result;
    } catch (error) {
      status.show(error.message, { error: true });
      return null;
    }
  }

  const categoryName = (id) => data.categories.find((c) => c.id === id)?.name || "";
  const accountName = (id) => data.accounts.find((a) => a.id === id)?.name || "";
  function categorySelect(selected, label = "Category") {
    return el("select", { class: "form-control bg-select", "aria-label": label },
      el("option", { value: "" }, "Choose a category…"),
      data.categories.map((c) => el("option", { value: c.id, selected: c.id === selected }, `${c.name} · ${c.necessary ? "Necessary" : "Unnecessary"}`)));
  }

  // The editor under a transaction: category + Just this / Always, or Exclude.
  function editor(t) {
    const select = categorySelect(t.categoryId);
    let scope = t.merchantKey ? "always" : "one";
    const tabs = el("div", { class: "segmented-control bg-scope", role: "group", "aria-label": "Apply to" });
    const tab = (value, label) => {
      const button = el("button", { type: "button", class: `segmented-tab${scope === value ? " active" : ""}`, "aria-pressed": String(scope === value), disabled: value === "always" && !t.merchantKey }, label);
      button.addEventListener("click", () => {
        scope = value;
        for (const b of tabs.children) {
          b.classList.toggle("active", b === button);
          b.setAttribute("aria-pressed", String(b === button));
        }
      });
      return button;
    };
    tabs.append(tab("one", "Just this"), tab("always", "Always"));
    const save = el("button", { type: "button", class: "button button-primary" }, "Save");
    save.addEventListener("click", () => {
      if (!select.value) return status.show("Choose a category first.", { error: true });
      return act(() => api.post(`${API}/transactions/${t.id}/category`, { categoryId: select.value, scope }),
        (r) => (scope === "always" ? `Saved for ${t.merchantKey} (${r.moved} purchase${r.moved === 1 ? "" : "s"}).` : "Saved."));
    });
    const exclude = el("button", { type: "button", class: "button button-secondary" }, t.bucket === "excluded" ? "Back to To classify" : "Exclude");
    exclude.addEventListener("click", () => act(() => api.post(`${API}/transactions/${t.id}/exclude`, { excluded: t.bucket !== "excluded" }),
      t.bucket === "excluded" ? "Moved to To classify." : "Excluded: not counted."));
    return el("div", { class: "bg-editor" },
      t.merchantKey ? el("p", { class: "muted bg-small" }, "Merchant key: ", el("code", { class: "bg-key" }, t.merchantKey)) : null,
      select, tabs,
      el("p", { class: "muted bg-small" }, t.merchantKey
        ? "Always: every purchase from this merchant, now and in future imports."
        : "No merchant to remember, so this one is set on its own."),
      el("div", { class: "bg-actions" }, save, exclude));
  }

  function txRow(t, { showCategory = false } = {}) {
    const id = `tx-${t.id}`;
    const isOpen = open.has(id);
    const why = reasonLabel(t);
    const account = !accountFilter && data.accounts.length > 1 ? accountName(t.accountId) : "";
    const button = el("button", { type: "button", class: "bg-tx", "aria-expanded": String(isOpen) },
      el("span", { class: "bg-tx-main" },
        el("span", { class: "bg-tx-desc" }, t.description),
        t.location ? el("span", { class: "bg-tx-location muted" }, t.location) : null,
        el("span", { class: "bg-tx-meta muted" }, shortDate(t.date), account ? ` · ${account}` : "",
          showCategory && t.categoryId ? ` · ${categoryName(t.categoryId)}` : "",
          why ? el("span", { class: `chip bg-why${why.auto ? " is-auto" : ""}` }, why.text) : null)),
      el("span", { class: `bg-amount${t.amountCents < 0 ? " is-refund" : ""}` }, money(t.amountCents)));
    button.addEventListener("click", () => {
      if (isOpen) open.delete(id);
      else open.add(id);
      draw();
    });
    return el("li", { class: "bg-tx-item" }, button, isOpen ? editor(t) : null);
  }

  function summary() {
    const { necessaryCents, unnecessaryCents, totalCents, unclassifiedCents } = data.totals;
    return el("section", { class: "card bg-summary", "aria-label": "Totals" },
      el("div", { class: "bg-stat" }, el("span", { class: "muted" }, "Necessary"), el("strong", {}, money(necessaryCents))),
      el("div", { class: "bg-stat" }, el("span", { class: "muted" }, "Unnecessary"), el("strong", { class: "is-unnecessary" }, money(unnecessaryCents))),
      el("div", { class: "bg-stat is-total" }, el("span", { class: "muted" }, "Total"), el("strong", {}, money(totalCents))),
      unclassifiedCents ? el("p", { class: "muted bg-small bg-summary-note" }, `${money(unclassifiedCents)} this month isn't classified yet, so it isn't counted.`) : null);
  }

  function categories() {
    return el("section", { class: "bg-categories", "aria-label": "Categories" },
      data.categories.map((c) => {
        const id = `cat-${c.id}`;
        const isOpen = open.has(id);
        const head = el("button", { type: "button", class: "card bg-cat", "aria-expanded": String(isOpen) },
          el("span", { class: "bg-cat-name" }, c.name),
          el("span", { class: `chip bg-kind${c.necessary ? "" : " is-unnecessary"}` }, c.necessary ? "Necessary" : "Unnecessary"),
          el("span", { class: "bg-cat-total" }, money(c.totalCents)),
          el("span", { class: `bg-chevron${isOpen ? " is-open" : ""}`, "aria-hidden": "true" }, icon("chevron")));
        head.addEventListener("click", () => {
          if (isOpen) open.delete(id);
          else open.add(id);
          draw();
        });
        return el("div", { class: "bg-cat-wrap" }, head,
          isOpen ? (c.transactions.length
            ? el("ul", { class: "bg-tx-list" }, c.transactions.map((t) => txRow(t)))
            : el("p", { class: "muted bg-empty" }, "Nothing this month.")) : null);
      }));
  }

  function conflicts() {
    if (!data.conflicts.length) return null;
    return el("section", { class: "card bg-block is-warn", "aria-label": "Conflicts" },
      el("h2", { class: "bg-h2" }, "Changed in both places ", el("span", { class: "bg-badge" }, String(data.conflicts.length))),
      el("p", { class: "muted bg-small" }, "These were changed in the app and in the sheet since the last sync. Pick which one to keep."),
      el("ul", { class: "bg-tx-list" }, data.conflicts.map((t) => {
        const app = t.bucket === "excluded" ? "Excluded" : categoryName(t.categoryId) || "Not classified";
        const keepApp = el("button", { type: "button", class: "button button-secondary" }, `App: ${app}`);
        const keepSheet = el("button", { type: "button", class: "button button-secondary" }, `Sheet: ${t.conflictCategory}`);
        keepApp.addEventListener("click", () => act(() => api.post(`${API}/transactions/${t.id}/conflict`, { use: "app" }), "Kept the app's. The sheet gets it at the next sync."));
        keepSheet.addEventListener("click", () => act(() => api.post(`${API}/transactions/${t.id}/conflict`, { use: "sheet" }), "Kept the sheet's."));
        return el("li", { class: "bg-conflict" },
          el("p", { class: "bg-tx-desc" }, t.description, el("span", { class: "muted" }, ` · ${shortDate(t.date)} · ${money(t.amountCents)}`)),
          el("div", { class: "bg-actions" }, keepApp, keepSheet));
      })));
  }

  function checkThese() {
    if (!data.checkThese.length) return null;
    return el("section", { class: "card bg-block", "aria-label": "Check these" },
      el("h2", { class: "bg-h2" }, "Check these ", el("span", { class: "bg-badge" }, String(data.checkThese.length))),
      el("p", { class: "muted bg-small" }, "Sorted automatically from a suggestion. Confirm to remember the merchant, or change it."),
      el("ul", { class: "bg-tx-list" }, data.checkThese.map((t) => {
        const ok = el("button", { type: "button", class: "button button-primary bg-confirm" }, icon("check"), el("span", {}, `${categoryName(t.categoryId)} is right`));
        ok.addEventListener("click", () => act(() => api.post(`${API}/transactions/${t.id}/confirm`, {}), "Remembered."));
        return el("li", { class: "bg-check" }, txRow(t, { showCategory: true }), ok);
      })));
  }

  function toClassify() {
    const addForm = categoryForm(api, { onSaved: (name) => load().then(() => status.show(`Added ${name}.`)), status });
    const latest = data.latestImport;
    let bulk = null;
    if (latest?.openETransfers) {
      bulk = el("button", { type: "button", class: "button button-secondary bg-wide" }, `Exclude all e-transfers in this import (${latest.openETransfers})`);
      bulk.addEventListener("click", () => act(() => api.post(`${API}/imports/${latest.id}/exclude-e-transfers`, {}), (r) => `Excluded ${r.excluded} e-transfer${r.excluded === 1 ? "" : "s"}.`));
    }
    const groups = data.toClassify.map((group) => {
      const select = categorySelect(null, `Category for ${group.merchantKey}`);
      const save = el("button", { type: "button", class: "button button-primary" }, "Save for this merchant");
      const classify = (categoryId) => act(() => api.post(`${API}/merchants/classify`, { merchantKey: group.merchantKey, categoryId }),
        (r) => `${group.merchantKey}: ${categoryName(categoryId)} (${r.moved} purchase${r.moved === 1 ? "" : "s"}).`);
      save.addEventListener("click", () => (select.value ? classify(select.value) : status.show("Choose a category first.", { error: true })));
      const quick = [];
      if (group.suggestion) {
        const b = el("button", { type: "button", class: "button button-secondary bg-suggest" }, icon("sparkle"), el("span", {}, `Suggested: ${categoryName(group.suggestion.categoryId)}`));
        b.addEventListener("click", () => classify(group.suggestion.categoryId));
        quick.push(b);
      }
      for (const id of group.candidateIds) {
        if (group.suggestion?.categoryId === id) continue;
        const b = el("button", { type: "button", class: "button button-secondary bg-suggest" }, `From your sheet: ${categoryName(id)}`);
        b.addEventListener("click", () => classify(id));
        quick.push(b);
      }
      const id = `group-${group.merchantKey}`;
      const more = el("details", { class: "bg-more", open: open.has(id) },
        el("summary", {}, `${group.count} purchase${group.count === 1 ? "" : "s"}`),
        el("ul", { class: "bg-tx-list" }, group.transactions.map((t) => txRow(t))));
      more.addEventListener("toggle", () => (more.open ? open.add(id) : open.delete(id)));
      return el("li", { class: "bg-group" },
        el("div", { class: "bg-group-head" },
          el("code", { class: "bg-key" }, group.merchantKey),
          el("span", { class: "bg-amount" }, money(group.totalCents))),
        quick.length ? el("div", { class: "bg-quick" }, quick) : null,
        el("div", { class: "bg-row" }, select, save),
        more);
    });
    const singles = data.toClassifySingle.map((t) => txRow(t));
    let ask = null;
    if (data.suggestionsOn && data.toClassify.some((g) => !g.suggestion)) {
      ask = el("button", { type: "button", class: "button button-secondary bg-wide" }, icon("sparkle"), el("span", {}, "Suggest categories"));
      ask.addEventListener("click", () => act(() => api.post(`${API}/suggestions`, {}),
        (r) => `Asked about ${r.asked} merchant${r.asked === 1 ? "" : "s"}${r.applied ? `; ${r.applied} sorted for you to check` : ""}.`));
    }
    return el("section", { class: "card bg-block", "aria-label": "To classify" },
      el("h2", { class: "bg-h2" }, "To classify ", el("span", { class: "bg-badge" }, String(data.toClassifyCount))),
      data.toClassifyCount
        ? el("p", { class: "muted bg-small" }, "Every month. Classify a merchant once and its purchases, now and in future imports, follow.")
        : el("p", { class: "muted bg-small" }, "Nothing to classify."),
      el("details", { class: "bg-more bg-add" }, el("summary", {}, "Add a category"), addForm),
      ask, bulk,
      groups.length ? el("ul", { class: "bg-groups" }, groups) : null,
      singles.length ? el("h3", { class: "bg-h3" }, "No merchant (e-transfers and withdrawals): one at a time") : null,
      singles.length ? el("ul", { class: "bg-tx-list" }, singles) : null);
  }

  function excluded() {
    if (!data.excluded.length) return null;
    return el("details", { class: "card bg-block bg-excluded" },
      el("summary", { class: "bg-h2" }, `Excluded this month (${data.excluded.length}) · not counted`),
      el("ul", { class: "bg-tx-list" }, data.excluded.map((t) => txRow(t))));
  }

  // Card holds and the credits that cancelled them: closed (hidden) unless opened.
  function reversed() {
    const rows = data.reversed || [];
    if (!rows.length) return null;
    const pairs = Math.ceil(rows.length / 2);
    return el("details", { class: "card bg-block bg-excluded" },
      el("summary", { class: "bg-h2" }, `Holds and reversals (${pairs} pair${pairs === 1 ? "" : "s"}) · not counted`),
      el("p", { class: "muted bg-small" }, "A charge and the credit that cancelled it within 3 days. “Back to To classify” puts both back."),
      el("ul", { class: "bg-tx-list" }, rows.map((t) => txRow(t))));
  }

  // ---- Upload and sync ----

  // Which account the file is from (its format is checked against the file), or a new one.
  function uploadCard() {
    const hasAccounts = data.accounts.length > 0;
    const choose = el("select", { class: "form-control", id: "bg-upload-account", "aria-label": "Account" },
      data.accounts.map((a) => el("option", { value: a.id, selected: a.id === uploadAccount },
        `${a.name} · ${a.formatLabel}${a.last4 ? ` ····${a.last4}` : ""}`)));
    choose.addEventListener("change", () => { uploadAccount = choose.value; });
    const pick = el("label", { class: "button button-primary bg-wide", for: "bg-file" }, "Choose the CSV file");

    const name = el("input", { class: "form-control", id: "bg-account-name", maxlength: "60", placeholder: "Scotia Visa", autocomplete: "off" });
    const format = el("select", { class: "form-control", id: "bg-account-format" },
      data.formats.map((f) => el("option", { value: f.id, disabled: !f.available }, f.label)));
    const add = el("button", { type: "submit", class: "button button-secondary" }, "Add account");
    const form = el("form", { class: "bg-account-form" },
      el("label", { for: "bg-account-name" }, "Account name"), name,
      el("label", { for: "bg-account-format" }, "Export format"), format,
      el("p", { class: "muted bg-small" }, "Leave account and card numbers out of the name. A card's last 4 digits are read from its first file."),
      add);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const made = await act(() => api.post(`${API}/accounts`, { name: name.value, format: format.value }), (r) => `Added ${r.account.name}.`);
      if (made) {
        uploadAccount = made.account.id;
        draw();
      }
    });
    return el("section", { class: "card bg-block bg-upload-card" },
      el("h2", { class: "bg-h2" }, "Upload a bank export"),
      hasAccounts ? el("label", { for: "bg-upload-account" }, "From account") : el("p", { class: "muted bg-small" }, "Add the account this file comes from first."),
      hasAccounts ? choose : null,
      hasAccounts ? pick : null,
      el("details", { class: "bg-new-account", open: !hasAccounts }, el("summary", {}, "New account"), form));
  }

  const fileInput = el("input", { type: "file", accept: ".csv,text/csv", class: "bg-file", id: "bg-file" });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    if (!uploadAccount) {
      status.show("Add an account first.", { error: true });
      return;
    }
    status.show("Reading the file…");
    try {
      const text = await file.text();
      const { import: made, suggestionsError } = await api.uploadText(`${API}/imports?account=${encodeURIComponent(uploadAccount)}`, text);
      uploadOpen = false;
      await load(null);
      setChildren(panel, el("div", { class: "card bg-result", role: "status" },
        el("h2", { class: "bg-h2" }, `Imported into ${made.account.name}`),
        made.cardWarning ? el("p", { class: "bg-warn bg-small" }, made.cardWarning) : null,
        el("ul", { class: "bg-facts" },
          el("li", {}, `${made.added} new of ${made.read} rows (${made.duplicates} already here)`),
          el("li", {}, `${made.sorted} sorted by your rules or obvious merchants`),
          made.suggested ? el("li", {}, `${made.suggested} sorted from suggestions: see Check these`) : null,
          el("li", {}, `${made.excluded} excluded (transfers, payments, deposits…)`),
          made.reversed ? el("li", {}, `${made.reversed} card hold${made.reversed === 1 ? "" : "s"} matched with ${made.reversed === 1 ? "its" : "their"} reversal: hidden, not counted`) : null,
          made.rekeyed ? el("li", {}, `${made.rekeyed} earlier rows given updated merchant names`) : null,
          made.ignored ? el("li", {}, `${made.ignored} $0.00 row${made.ignored === 1 ? "" : "s"} ignored`) : null,
          made.pending ? el("li", {}, `${made.pending} pending row${made.pending === 1 ? "" : "s"} skipped: ${made.pending === 1 ? "it comes" : "they come"} in once posted`) : null,
          made.last4Set ? el("li", {}, `Card ending ${made.last4Set} saved on this account`) : null,
          el("li", {}, `${made.toClassify} to classify`),
          made.skipped ? el("li", {}, `${made.skipped} rows skipped (unreadable date or amount)`) : null,
          made.unknownLabels.length ? el("li", {}, `New bank labels, sent to To classify: ${made.unknownLabels.join(", ")}`) : null),
        suggestionsError ? el("p", { class: "muted bg-small" }, `Suggestions: ${suggestionsError}`) : null));
      status.show("Imported.");
    } catch (error) {
      status.show(error.message, { error: true });
    }
  });

  async function sync(body = {}) {
    status.show("Syncing with your sheet…");
    try {
      const result = await api.post(`${API}/sheet/sync`, body, { timeoutMs: 120_000 });
      if (result.needsConfirm) {
        status.show("Check what will be written, then confirm.");
        setChildren(panel, previewCard(result.preview, { first: true }));
        return;
      }
      await load();
      setChildren(panel, el("div", { class: "card bg-result", role: "status" },
        el("h2", { class: "bg-h2" }, "Synced"),
        el("ul", { class: "bg-facts" },
          el("li", {}, `Transactions tab: ${result.logRows} row${result.logRows === 1 ? "" : "s"} written`),
          result.monthTabs.length ? el("li", {}, `Month tabs written: ${result.monthTabs.join(", ")}`) : el("li", {}, "Month tabs: nothing changed"),
          result.backups.length ? el("li", {}, `Backups made: ${result.backups.join(", ")}`) : null,
          result.fromSheet.length ? el("li", {}, `From the sheet: ${result.fromSheet.map((c) => `${c.description} → ${c.category}`).join("; ")}`) : null,
          result.conflicts ? el("li", {}, `${result.conflicts} changed in both places: choose below`) : null,
          result.unknown.length ? el("li", {}, `Not one of your categories (left in the sheet): ${result.unknown.map((u) => `“${u.sheet}”`).join(", ")}`) : null,
          result.skipped.length ? el("li", {}, `Not written (not ticked): ${result.skipped.join(", ")}`) : null,
          result.handRows ? el("li", {}, `${result.handRows} row${result.handRows === 1 ? "" : "s"} typed in the sheet without an App ID were left alone`) : null),
        result.skipped.length ? previewLink() : null));
      status.show("Synced.");
    } catch (error) {
      status.show(error.message, { error: true });
    }
  }

  function previewLink() {
    const b = el("button", { type: "button", class: "button button-secondary" }, "Choose tabs to include");
    b.addEventListener("click", async () => {
      try {
        const { preview } = await api.get(`${API}/sheet/preview`);
        setChildren(panel, previewCard(preview, { first: false }));
      } catch (error) {
        status.show(error.message, { error: true });
      }
    });
    return b;
  }

  function previewCard(preview, { first }) {
    const ticks = [];
    const words = { create: "New tab", write: "Written", update: "Updated", unchanged: "No change" };
    const rows = preview.tabs.map((tab) => {
      let tick = null;
      if (tab.needsTick) {
        tick = el("input", { type: "checkbox", class: "bg-check-input", checked: tab.ticked, "aria-label": `Write ${tab.title}` });
        ticks.push({ tick, title: tab.title });
      }
      return el("li", { class: `bg-preview-row${tab.needsTick ? " needs-tick" : ""}` },
        tick ? el("label", { class: "bg-tick" }, tick, el("span", {}, tab.title)) : el("strong", {}, tab.title),
        el("span", { class: "muted bg-small" }, [
          tab.needsTick ? "Already has data the app didn't write: only written if ticked" : words[tab.action] || tab.action,
          tab.backup ? `backup first as “${tab.backup}”` : null,
          tab.kind === "log" ? `${tab.rows} transactions` : `${tab.months.join(" + ")}: ${tab.amounts} amounts${tab.unclassified ? `, ${tab.unclassified} not classified (left out)` : ""}`,
          tab.kind === "month" && tab.formulas?.[0]?.[0] ? `sums like ${tab.formulas[0][0]} on row ${tab.sumsRow}` : null
        ].filter(Boolean).join(" · ")));
    });
    const confirm = el("button", { type: "button", class: "button button-primary" }, first ? "Confirm and write" : "Save and sync");
    confirm.addEventListener("click", () => sync({ confirm: true, include: ticks.filter((t) => t.tick.checked).map((t) => t.title) }));
    const cancel = el("button", { type: "button", class: "button button-secondary" }, "Cancel");
    cancel.addEventListener("click", () => setChildren(panel));
    return el("div", { class: "card bg-preview" },
      el("h2", { class: "bg-h2" }, first ? "Before the first write" : "Tabs to include"),
      el("p", { class: "muted bg-small" }, "Only your connected sheet is written. Tabs with data are copied as a backup before they're written. Rows are never deleted from the Transactions tab."),
      el("ul", { class: "bg-preview-list" }, rows),
      preview.unknown?.length ? el("p", { class: "muted bg-small" }, `Categories typed in the sheet that aren't yours: ${preview.unknown.map((u) => `“${u.sheet}”`).join(", ")}`) : null,
      el("div", { class: "bg-actions" }, confirm, cancel));
  }

  function draw() {
    const index = data.months.indexOf(month);
    const prev = el("button", { type: "button", class: "button button-secondary bg-nav", "aria-label": "Earlier month", disabled: index === -1 || index >= data.months.length - 1 }, icon("chevron-left"));
    const next = el("button", { type: "button", class: "button button-secondary bg-nav bg-nav-next", "aria-label": "Later month", disabled: index <= 0 }, icon("chevron"));
    prev.addEventListener("click", () => load(data.months[index + 1]));
    next.addEventListener("click", () => load(data.months[index - 1]));
    const picker = el("select", { class: "form-control bg-month", "aria-label": "Month" },
      (data.months.length ? data.months : [month]).map((m) => el("option", { value: m, selected: m === month }, monthName(m))));
    picker.addEventListener("change", () => load(picker.value));

    const upload = el("button", { type: "button", class: "button button-primary bg-upload", "aria-expanded": String(uploadOpen) }, icon("download"), el("span", {}, "Upload CSV"));
    upload.addEventListener("click", () => {
      uploadOpen = !uploadOpen;
      if (uploadOpen) setChildren(panel);
      draw();
    });
    let syncButton = null;
    if (data.sheet.connected) {
      syncButton = el("button", { type: "button", class: "button button-secondary" }, icon("sync"), el("span", {}, "Sync with Google Sheet"));
      syncButton.addEventListener("click", () => sync());
    }
    const rules = el("a", { href: "/budget/rules", class: "button button-secondary" }, "Rules and categories");
    rules.addEventListener("click", (event) => {
      event.preventDefault();
      navigate("/budget/rules");
    });

    const autoExclude = el("input", { type: "checkbox", class: "bg-check-input", checked: data.settings.autoExcludeETransfers });
    autoExclude.addEventListener("change", () => act(() => api.put(`${API}/settings`, { autoExcludeETransfers: autoExclude.checked }),
      autoExclude.checked ? "E-transfers in future imports go straight to Excluded." : "E-transfers in future imports go to To classify."));
    let bootstrap = null;
    if (data.sheet.connected) {
      bootstrap = el("a", { href: "/budget/bootstrap", class: "button button-secondary bg-wide" }, data.sheet.bootstrapSaved ? "Learn from my sheet again" : "Learn my categories from my sheet");
      bootstrap.addEventListener("click", (event) => {
        event.preventDefault();
        navigate("/budget/bootstrap");
      });
    }

    let filter = null;
    if (data.accounts.length > 1) {
      filter = el("select", { class: "form-control bg-account-filter", "aria-label": "Account" },
        el("option", { value: "", selected: !accountFilter }, "All accounts"),
        data.accounts.map((a) => el("option", { value: a.id, selected: a.id === accountFilter }, a.name)));
      filter.addEventListener("change", () => {
        accountFilter = filter.value;
        load(null);
      });
    }

    setChildren(body,
      uploadOpen ? uploadCard() : null,
      filter,
      el("div", { class: "bg-monthbar" }, prev, picker, next),
      summary(),
      categories(),
      conflicts(),
      checkThese(),
      toClassify(),
      excluded(),
      reversed(),
      el("section", { class: "card bg-block bg-settings" },
        el("label", { class: "bg-tick" }, autoExclude, el("span", {}, "Auto-exclude e-transfers in future imports")),
        bootstrap,
        data.sheet.connected
          ? el("p", { class: "muted bg-small" }, data.sheet.lastError ? `Last sync failed: ${data.sheet.lastError}` : data.sheet.lastSyncedAt ? `Last synced ${new Date(data.sheet.lastSyncedAt).toLocaleString()}.` : "Not synced yet.")
          : el("p", { class: "muted bg-small" }, "Connect a Google Sheet in Settings → Connections to see your budget there too.")));
    setChildren(toolbar, upload, syncButton, rules);
  }

  const toolbar = el("div", { class: "bg-toolbar" });
  page.append(fileInput, toolbar, status.node, panel, body);
  await load(null);
  return undefined;
}
