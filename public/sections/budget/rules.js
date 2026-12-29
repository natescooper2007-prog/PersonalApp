// Budget → Rules and categories: each merchant rule (key -> category, change or delete) and
// your categories (rename, Necessary/Unnecessary, delete, add at the end).
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { categoryForm, setChildren, statusLine } from "./common.js";

const API = "/api/budget";
const SOURCES = { user: "set by you", bootstrap: "learned from your sheet", sheet: "changed in your sheet" };

export async function renderRules(root, { api, setTitle, setBack }) {
  setTitle?.("Rules and categories");
  setBack?.("/budget", "Back to Budget");
  const page = el("div", { class: "bg-page" });
  const status = statusLine();
  const body = el("div", { class: "bg-body" });
  page.append(status.node, body);
  root.replaceChildren(page);
  let data;

  async function load() {
    try {
      data = await api.get(`${API}/rules`);
      draw();
    } catch (error) {
      status.show(error.message, { error: true });
    }
  }
  async function act(request, message) {
    status.show("Saving…");
    try {
      const result = await request();
      await load();
      status.show(typeof message === "function" ? message(result) : message);
    } catch (error) {
      status.show(error.message, { error: true });
    }
  }

  function ruleRow(rule) {
    const select = el("select", { class: "form-control bg-select", "aria-label": `Category for ${rule.merchantKey}` },
      data.categories.map((c) => el("option", { value: c.id, selected: c.id === rule.categoryId }, c.name)));
    select.addEventListener("change", () => act(() => api.patch(`${API}/rules/${rule.id}`, { categoryId: select.value }),
      (r) => `${rule.merchantKey} now goes to ${select.selectedOptions[0].textContent} (${r.moved} purchase${r.moved === 1 ? "" : "s"}).`));
    const remove = el("button", { type: "button", class: "button button-secondary bg-icon-button", "aria-label": `Delete the rule for ${rule.merchantKey}` }, icon("trash"));
    remove.addEventListener("click", () => {
      if (!confirm(`Delete the rule for ${rule.merchantKey}? Its purchases go back to To classify (or the obvious-merchants list).`)) return;
      act(() => api.delete(`${API}/rules/${rule.id}`), "Rule deleted.");
    });
    return el("li", { class: "bg-rule" },
      el("div", { class: "bg-rule-head" },
        el("code", { class: "bg-key" }, rule.merchantKey),
        el("span", { class: "muted bg-small" }, `${SOURCES[rule.source] || rule.source} · ${rule.transactions} purchase${rule.transactions === 1 ? "" : "s"}`),
        rule.stale ? el("span", { class: "bg-small bg-warn" }, "Saved before merchant names changed and matches nothing now: upload that CSV again to update it, or delete it.") : null),
      el("div", { class: "bg-row" }, select, remove));
  }

  function categoryRow(c) {
    const name = el("input", { type: "text", class: "form-control", value: c.name, maxlength: "60", "aria-label": "Category name" });
    const kind = el("select", { class: "form-control bg-select", "aria-label": `${c.name}: Necessary or Unnecessary` },
      el("option", { value: "true", selected: c.necessary }, "Necessary"),
      el("option", { value: "false", selected: !c.necessary }, "Unnecessary"));
    const save = el("button", { type: "button", class: "button button-secondary" }, "Save");
    save.addEventListener("click", () => act(() => api.patch(`${API}/categories/${c.id}`, { name: name.value, necessary: kind.value === "true" }), "Saved."));
    const remove = el("button", { type: "button", class: "button button-secondary bg-icon-button", "aria-label": `Delete ${c.name}` }, icon("trash"));
    remove.addEventListener("click", () => {
      if (!confirm(`Delete ${c.name}? Its purchases go back to To classify and its rules are deleted.`)) return;
      act(() => api.delete(`${API}/categories/${c.id}`), (r) => `Deleted. ${r.toClassify} purchase${r.toClassify === 1 ? "" : "s"} to classify again.`);
    });
    return el("li", { class: "bg-rule" }, name, el("div", { class: "bg-row" }, kind, save, remove));
  }

  function draw() {
    const rules = data.rules;
    setChildren(body,
      el("section", { class: "card bg-block" },
        el("h2", { class: "bg-h2" }, "Merchant rules ", el("span", { class: "bg-badge" }, String(rules.length))),
        el("p", { class: "muted bg-small" }, "A rule sends every purchase whose merchant key matches to a category, now and in future imports. Your rules always win over the obvious-merchants list."),
        rules.length ? el("ul", { class: "bg-groups" }, rules.map(ruleRow)) : el("p", { class: "muted" }, "No rules yet. Classify a merchant with “Always” and it shows up here.")),
      el("section", { class: "card bg-block" },
        el("h2", { class: "bg-h2" }, "Categories"),
        el("p", { class: "muted bg-small" }, "In your sheet's column order. Renaming a built-in category makes it yours, so the obvious-merchants list stops filling it."),
        el("ul", { class: "bg-groups" }, data.categories.map(categoryRow)),
        el("h3", { class: "bg-h3" }, "Add a category"),
        categoryForm(api, { onSaved: (n) => load().then(() => status.show(`Added ${n}.`)), status })));
  }

  await load();
  return undefined;
}
