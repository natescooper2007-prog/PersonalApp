// Budget → Learn from my sheet: matches your imported purchases to the amounts in the month
// tab you filled in by hand, and shows matched / ambiguous / unmatched before any rule is
// saved. The sheet is only read here.
import { el } from "../../js/ui.js";
import { money, setChildren, shortDate, statusLine } from "./common.js";

const API = "/api/budget";

export async function renderBootstrap(root, { api, setTitle, setBack, navigate }) {
  setTitle?.("Learn from my sheet");
  setBack?.("/budget", "Back to Budget");
  const page = el("div", { class: "bg-page" });
  const status = statusLine();
  const body = el("div", { class: "bg-body" });
  page.append(status.node, body);
  root.replaceChildren(page);
  status.show("Reading your sheet…");
  let report;
  try {
    report = await api.get(`${API}/bootstrap`);
    status.show("");
  } catch (error) {
    status.show(error.message, { error: true });
    return undefined;
  }

  const line = (t, extra) => el("li", { class: "bg-report-row" },
    el("span", { class: "bg-tx-main" },
      el("span", { class: "bg-tx-desc" }, t.description),
      el("span", { class: "bg-tx-meta muted" }, `${shortDate(t.date)} · `, el("code", { class: "bg-key" }, t.merchantKey || "no merchant"), extra ? ` · ${extra}` : "")),
    el("span", { class: "bg-amount" }, money(t.amountCents)));
  const section = (title, items, render, note) => el("details", { class: "card bg-block", open: items.length > 0 && items.length <= 40 },
    el("summary", { class: "bg-h2" }, `${title} (${items.length})`),
    note ? el("p", { class: "muted bg-small" }, note) : null,
    items.length ? el("ul", { class: "bg-tx-list" }, items.map(render)) : el("p", { class: "muted" }, "None."));

  // One tick per rule; ones that disagree with the obvious-merchants list start unticked.
  const ticks = report.rules.map((rule) => ({ rule, box: el("input", { type: "checkbox", class: "bg-check-input", checked: !rule.differsFrom, "aria-label": `Save ${rule.merchantKey} → ${rule.category}` }) }));
  const save = el("button", { type: "button", class: "button button-primary bg-wide" });
  const label = () => {
    const n = ticks.filter((t) => t.box.checked).length;
    save.textContent = `Save ${n} rule${n === 1 ? "" : "s"}`;
  };
  for (const { box } of ticks) box.addEventListener("change", label);
  label();
  save.disabled = !report.rules.length && !report.matched.length;
  save.addEventListener("click", async () => {
    save.disabled = true;
    status.show("Saving…");
    try {
      const skip = ticks.filter((t) => !t.box.checked).map((t) => t.rule.merchantKey);
      const result = await api.post(`${API}/bootstrap/save`, { confirm: true, skip });
      status.show(`Saved ${result.rules} rules; ${result.moved} purchases sorted. ${result.ambiguous} left in To classify with their candidates.`);
      setTimeout(() => navigate("/budget"), 1200);
    } catch (error) {
      status.show(error.message, { error: true });
      save.disabled = false;
    }
  });

  setChildren(body,
    el("section", { class: "card bg-block" },
      el("h2", { class: "bg-h2" }, `From “${report.tab}”`),
      el("p", { class: "muted bg-small" }, `${report.months.join(" and ")}: each imported purchase is matched to an amount in the tab. Nothing is saved until you press Save.`),
      el("ul", { class: "bg-facts" },
        el("li", {}, `${report.matched.length} matched one category`),
        el("li", {}, `${report.ambiguous.length} ambiguous (go to To classify with the candidates)`),
        el("li", {}, `${report.unmatched.length} not in the tab`),
        el("li", {}, `${report.tabOnly.length} amounts in the tab with no imported purchase`),
        report.otherColumns.length ? el("li", {}, `Columns that aren't your categories: ${report.otherColumns.join(", ")}`) : null),
      save),
    section("Rules to save", ticks, ({ rule, box }) => el("li", { class: "bg-report-row" },
      el("label", { class: "bg-tick" }, box, el("span", { class: "bg-tx-main" },
        el("code", { class: "bg-key" }, rule.merchantKey),
        rule.differsFrom ? el("span", { class: "muted bg-small" }, `The obvious-merchants list says ${rule.differsFrom}: check this one`) : null)),
      el("span", {}, rule.category)), "Untick any rule you don't want. Unticked merchants stay as they are."),
    section("Matched", report.matched, (t) => line(t, t.category)),
    section("Ambiguous", report.ambiguous, (t) => line(t, `${t.reason}: ${t.candidates.join(" or ")}`)),
    section("Not in the tab", report.unmatched, (t) => line(t, t.note)),
    section("In the tab only", report.tabOnly, (a) => el("li", { class: "bg-report-row" }, el("span", {}, a.column), el("span", { class: "bg-amount" }, money(a.amountCents))),
      "Often several purchases added together, or ones paid another way (like a credit card)."));
  return undefined;
}
