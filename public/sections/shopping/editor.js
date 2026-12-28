// Shopping: paste notes -> "Read my notes" (one Claude call) -> review and edit -> save.
// For an existing category the review is a merge: New, Changed (tick Update), Not in your
// new notes (tick Remove; kept otherwise) and how many are unchanged. Nothing is saved
// before Save.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { STATUS_LABELS, setChildren, tierChoices, tierText } from "./common.js";

const API = "/api/shopping";
const FIELD_LABELS = { tier: "Price", standout: "Standout", origin: "Origin", group: "Group", status: "Status", notes: "Note" };

function show(field, value) {
  if (value === null || value === undefined || value === "") return "none";
  if (field === "tier") return tierText(value);
  if (field === "status") return STATUS_LABELS[value] || "Complete";
  if (field === "group") return value || "No group";
  return String(value);
}

export async function renderEditor(root, ctx, categoryId) {
  const { api, setTitle, setBack, navigate } = ctx;
  const updating = Boolean(categoryId);
  setTitle?.(updating ? "Update from notes" : "New category");
  setBack?.(updating ? `/shopping/${categoryId}` : "/shopping", updating ? "Back" : "Shopping");
  const page = el("div", { class: "sh-page sh-editor" });
  root.replaceChildren(page);

  let existing = null;
  if (updating) {
    try {
      existing = await api.get(`${API}/categories/${categoryId}`);
    } catch (error) {
      page.append(el("p", { class: "view-error", role: "alert" }, error.message));
      return undefined;
    }
  }

  const state = { step: "paste", reading: false, preview: null, merge: null, saving: false, error: null };
  const title = el("input", {
    class: "form-control sh-title-input",
    maxlength: "120",
    placeholder: "e.g. Purse Brands 👛👜",
    value: existing?.category.title || "",
    autocomplete: "off",
    "aria-label": "Category title"
  });
  const notes = el("textarea", {
    class: "form-control sh-notes-input",
    rows: "14",
    maxlength: "50000",
    placeholder: "Paste your notes in your own format: a price key, group headings and a line per brand.",
    "aria-label": "Your notes"
  });
  notes.value = existing?.category.notesText || "";
  const error = el("p", { class: "view-error", role: "alert", hidden: true });
  const fail = (message) => { error.textContent = message; error.hidden = !message; };

  async function read() {
    fail("");
    if (!title.value.trim()) { fail("Give the category a title."); title.focus(); return; }
    if (!notes.value.trim()) { fail("Paste your notes first."); notes.focus(); return; }
    state.reading = true;
    draw();
    try {
      const result = await api.post(`${API}/read`, { title: title.value, notes: notes.value, ...(updating && { categoryId }) }, { timeoutMs: 120_000 });
      state.preview = result.preview;
      state.merge = result.merge;
      state.step = "review";
    } catch (caught) {
      fail(caught.message);
    } finally {
      state.reading = false;
    }
    draw();
    window.scrollTo({ top: 0 });
  }

  // ---- Review: editable brands ----

  function tagEditor(brand) {
    const input = el("input", { class: "sh-tag-input", placeholder: "Add tag", "aria-label": `Add a tag to ${brand.name}`, maxlength: "60", enterkeyhint: "done" });
    const add = () => {
      const value = input.value.trim().replace(/,$/, "");
      if (value && !brand.tags.some((tag) => tag.toLowerCase() === value.toLowerCase()) && brand.tags.length < 12) brand.tags.push(value);
      input.value = "";
      draw();
      page.querySelector(`[data-brand="${CSS.escape(brand.key)}"] .sh-tag-input`)?.focus();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === ",") { event.preventDefault(); add(); }
    });
    input.addEventListener("blur", () => { if (input.value.trim()) add(); });
    return el("div", { class: "sh-tag-editor" },
      brand.tags.map((tag, index) => el("span", { class: "sh-chip is-editable" }, tag,
        el("button", { type: "button", class: "sh-chip-x", "aria-label": `Remove tag ${tag}`, onclick: () => { brand.tags.splice(index, 1); draw(); } }, "×"))),
      input);
  }

  function reviewCard(brand, { onRemove, badge = null, extra = null } = {}) {
    const legend = state.preview.legend;
    const text = (field, label, max) => {
      const input = el("input", { class: "form-control", value: brand[field] || "", maxlength: String(max), "aria-label": `${label} for ${brand.name}`, placeholder: label, autocomplete: "off" });
      input.addEventListener("input", () => { brand[field] = input.value.trim() || null; });
      return input;
    };
    const name = el("input", { class: "form-control sh-review-name", value: brand.name, maxlength: "120", "aria-label": "Brand name", autocomplete: "off" });
    name.addEventListener("input", () => { brand.name = name.value; });
    const price = el("select", { class: "form-control sh-review-price", "aria-label": `Price for ${brand.name}` },
      el("option", { value: "" }, "No price"),
      tierChoices(legend, brand.tier).map((step) => el("option", { value: String(step), selected: brand.tier === step }, tierText(step))));
    price.addEventListener("change", () => { brand.tier = price.value === "" ? null : Number(price.value); brand.tierText = null; });
    return el("li", { class: `card sh-review${brand.status !== "complete" ? ` is-${brand.status}` : ""}`, "data-brand": brand.key },
      el("div", { class: "sh-review-top" }, name, price,
        onRemove ? el("button", { type: "button", class: "sh-icon-button", "aria-label": `Leave out ${brand.name}`, onclick: onRemove }, icon("trash")) : null),
      badge,
      STATUS_LABELS[brand.status] ? el("p", { class: `sh-flag is-${brand.status}` }, STATUS_LABELS[brand.status],
        brand.status === "partial" ? el("span", { class: "muted" }, " — kept as you wrote it") : null) : null,
      tagEditor(brand),
      el("div", { class: "sh-field-row" }, text("standout", "Standout product", 200), text("origin", "Origin", 120)),
      brand.notes ? el("p", { class: "muted sh-review-source" }, brand.notes) : null,
      extra);
  }

  function legendEditor() {
    const legend = state.preview.legend;
    if (!legend.length) return el("p", { class: "muted sh-hint" }, "No price key found in the notes. Prices are kept as the $ signs you wrote.");
    return el("section", { class: "card sh-legend-editor" },
      el("h3", { class: "sh-review-heading" }, "Price legend"),
      el("ul", { class: "sh-legend-rows" }, legend.map((row) => {
        const label = el("input", { class: "form-control", value: row.label, maxlength: "80", "aria-label": `Range for ${tierText(row.tier)}`, autocomplete: "off" });
        label.addEventListener("input", () => { row.label = label.value; });
        return el("li", { class: "sh-legend-row" }, el("span", { class: "sh-legend-symbol" }, tierText(row.tier)), label);
      })));
  }

  function reportLine() {
    const report = state.preview.report || {};
    const lines = [
      report.droppedBrands?.length ? `Left out (not in your notes): ${report.droppedBrands.join(", ")}.` : null,
      report.droppedDetails?.length || report.droppedTags?.length
        ? `${(report.droppedDetails?.length || 0) + (report.droppedTags?.length || 0)} detail(s) Claude suggested weren't in the brand's own text, so they were left out.`
        : null
    ].filter(Boolean);
    return lines.length ? el("div", { class: "st-note sh-report" }, icon("info"), el("div", {}, lines.map((line) => el("p", {}, line)))) : null;
  }

  function newReview() {
    const { groups, brands } = state.preview;
    return groups.map((group) => {
      const inGroup = brands.filter((brand) => (brand.group || "") === group.name);
      if (!inGroup.length) return null;
      return el("section", { class: "sh-group" },
        el("h3", { class: "sh-group-title" }, el("span", {}, group.name || "Brands"), el("span", { class: "sh-group-count" }, String(inGroup.length))),
        el("ul", { class: "sh-review-list" }, inGroup.map((brand) => reviewCard(brand, {
          onRemove: () => { state.preview.brands = state.preview.brands.filter((other) => other !== brand); draw(); }
        }))));
    });
  }

  function diffLines(item) {
    return el("ul", { class: "sh-diff" },
      Object.entries(item.changes).map(([field, change]) => field === "tags"
        ? el("li", {}, el("span", { class: "sh-diff-field" }, "Tags"),
          change.added.length ? el("span", { class: "sh-diff-add" }, `+ ${change.added.join(", ")}`) : null,
          change.removed.length ? el("span", { class: "sh-diff-remove" }, `− ${change.removed.join(", ")}`) : null)
        : el("li", {}, el("span", { class: "sh-diff-field" }, FIELD_LABELS[field] || field),
          el("span", { class: "sh-diff-from" }, show(field, change.from)), " → ",
          el("span", { class: "sh-diff-to" }, show(field, change.to)))));
  }

  function mergeReview() {
    const { added, changed, missing, unchanged } = state.merge;
    const check = (label, checked, onChange) => {
      const box = el("input", { type: "checkbox", class: "st-toggle-box", checked });
      box.addEventListener("change", () => onChange(box.checked));
      return el("label", { class: "sh-check" }, box, el("span", {}, label));
    };
    return [
      el("section", { class: "sh-group" },
        el("h3", { class: "sh-group-title" }, el("span", {}, "New"), el("span", { class: "sh-group-count" }, String(added.length))),
        added.length
          ? el("ul", { class: "sh-review-list" }, added.map((brand) => reviewCard(brand, {
            badge: brand.group ? el("p", { class: "muted sh-review-group" }, `In ${brand.group}`) : null,
            onRemove: () => { state.merge.added = state.merge.added.filter((other) => other !== brand); draw(); }
          })))
          : el("p", { class: "muted sh-empty-line" }, "No new brands.")),
      el("section", { class: "sh-group" },
        el("h3", { class: "sh-group-title" }, el("span", {}, "Changed"), el("span", { class: "sh-group-count" }, String(changed.length))),
        changed.length
          ? el("ul", { class: "sh-review-list" }, changed.map((item) => item.update
            ? reviewCard(item.next, {
              badge: el("div", {}, item.userEdited ? el("p", { class: "sh-flag" }, "You edited this card in the app") : null, diffLines(item)),
              extra: check("Update this brand", true, (on) => { item.update = on; draw(); })
            })
            : el("li", { class: "card sh-review is-skipped" },
              el("p", { class: "sh-review-name-text" }, item.name),
              item.userEdited ? el("p", { class: "sh-flag" }, "You edited this card in the app, so it stays as it is unless you tick Update.") : null,
              diffLines(item),
              check("Update this brand", false, (on) => { item.update = on; draw(); }))))
          : el("p", { class: "muted sh-empty-line" }, "Nothing changed.")),
      el("section", { class: "sh-group" },
        el("h3", { class: "sh-group-title" }, el("span", {}, "Not in your new notes"), el("span", { class: "sh-group-count" }, String(missing.length))),
        missing.length
          ? el("ul", { class: "sh-review-list" }, missing.map((item) => el("li", { class: `card sh-review${item.remove ? " is-removing" : ""}` },
            el("p", { class: "sh-review-name-text" }, item.name),
            el("p", { class: "muted" }, item.remove ? "Will be removed." : "Kept as it is."),
            check("Remove", item.remove, (on) => { item.remove = on; draw(); }))))
          : el("p", { class: "muted sh-empty-line" }, "Every brand is still in your notes.")),
      unchanged ? el("p", { class: "muted sh-hint" }, `${unchanged} brand${unchanged === 1 ? "" : "s"} unchanged.`) : null
    ];
  }

  // ---- Save ----

  function payload() {
    const base = {
      title: title.value,
      notesText: notes.value,
      legend: state.preview.legend.map(({ symbol, tier, label, min, max }) => ({ symbol, tier, label, min, max })),
      groups: state.preview.groups.map((group) => group.name)
    };
    const brandBody = (brand, id = null) => ({
      ...(id && { id }),
      name: brand.name,
      group: brand.group || "",
      tier: brand.tier,
      tierText: brand.tierText,
      tags: brand.tags,
      standout: brand.standout,
      origin: brand.origin,
      notes: brand.notes,
      status: brand.status
    });
    if (!state.merge) return { ...base, brands: state.preview.brands.map((brand) => brandBody(brand)) };
    return {
      ...base,
      brands: [
        ...state.merge.added.map((brand) => brandBody(brand)),
        ...state.merge.changed.map((item) => item.update ? brandBody(item.next, item.id) : { id: item.id, update: false })
      ],
      removeIds: state.merge.missing.filter((item) => item.remove).map((item) => item.id)
    };
  }

  async function save() {
    fail("");
    state.saving = true;
    draw();
    try {
      const saved = updating
        ? await api.put(`${API}/categories/${categoryId}/notes`, payload())
        : await api.post(`${API}/categories`, payload());
      navigate(`/shopping/${saved.category.id}`);
      return;
    } catch (caught) {
      fail(caught.message);
    }
    state.saving = false;
    draw();
  }

  function draw() {
    if (state.step === "paste") {
      setChildren(page,
        el("section", { class: "card sh-paste" },
          el("label", { class: "sh-field" }, el("span", { class: "sh-field-label" }, "Title"), title),
          el("label", { class: "sh-field" }, el("span", { class: "sh-field-label" }, updating ? "Your updated notes" : "Your notes"), notes),
          el("p", { class: "muted sh-hint" }, "Claude only sorts what you wrote into brands, tags and prices; anything not in your text is left out. Nothing is saved until you check it. Uses 1 Claude call."),
          error,
          el("button", { type: "button", class: "button button-primary sh-read", disabled: state.reading, onclick: read },
            state.reading ? el("span", { class: "sh-spinner", "aria-hidden": "true" }) : icon("sparkle"),
            el("span", {}, state.reading ? "Reading your notes…" : "Read my notes"))));
      return;
    }
    const count = state.merge
      ? `${state.merge.added.length} new · ${state.merge.changed.filter((item) => item.update).length} updated · ${state.merge.missing.filter((item) => item.remove).length} removed`
      : `${state.preview.brands.length} brands in ${state.preview.groups.filter((group) => state.preview.brands.some((brand) => (brand.group || "") === group.name)).length || 1} group(s)`;
    setChildren(page,
      el("div", { class: "sh-review-head" },
        el("h2", { class: "sh-hero-title" }, title.value),
        el("p", { class: "muted" }, "Check everything, fix what Claude got wrong, then save.")),
      reportLine(),
      legendEditor(),
      state.merge ? mergeReview() : newReview(),
      el("div", { class: "sh-save-bar" },
        el("span", { class: "sh-save-count" }, count),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.step = "paste"; draw(); } }, "Back"),
        el("button", { type: "button", class: "button button-primary", disabled: state.saving, onclick: save }, state.saving ? "Saving…" : "Save")),
      error);
  }

  draw();
  return undefined;
}
