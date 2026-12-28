// Breeding odds on the page: a pair with its estimated chance ("≈1%"), tap for
// what else that pair can hatch, "Other options", and the best pair with what you
// own next to the best possible one. Every number is the wiki's base odds (≈).
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, setChildren } from "./common.js";

// No percent: the wiki gives that dragon no odds (primaries, hybrids, a few others).
export const approx = (percent) => (percent ? `≈${percent}` : "no odds");
const parentText = (parent) => `${parent.name}${parent.trait ? ` · ${parent.trait}` : ""}`;
export const pairText = (pair) => pair.parents.map(parentText).join(" + ");

// What a pair can hatch, loaded on tap. pair: { parents: [{ id, trait }], cave }.
function outcomesPanel(api, pair, targetId) {
  const panel = el("div", { class: "dv-outcomes", "aria-live": "polite" }, el("p", { class: "muted dv-rift-note" }, "Working out what this pair can hatch…"));
  const [a, b] = pair.parents;
  const query = new URLSearchParams({ a: a.id, b: b.id });
  if (a.trait) query.set("ta", a.trait);
  if (b.trait) query.set("tb", b.trait);
  if (targetId) query.set("target", targetId);
  else if (pair.cave) query.set("cave", pair.cave);
  api.get(`${API}/outcomes?${query}`).then((data) => {
    // The target is always listed (first when it's outside the top results).
    let top = data.results.slice(0, 8);
    const target = data.results.find((item) => item.id === targetId);
    if (target && !top.includes(target)) top = [target, ...top.slice(0, 7)];
    setChildren(panel,
      data.target && !data.target.possible ? el("p", { class: "form-error" }, `This pair can't hatch ${data.target.name} by the wiki's rules.`) : null,
      top.length
        ? el("p", { class: "dv-outcome-line" }, top.flatMap((item, index) => [
          index ? " · " : null,
          el("span", { class: item.id === targetId ? "dv-outcome-target" : "" }, `${item.id === targetId ? "Target " : ""}${item.name} ${approx(item.percent)}`)
        ]))
        : el("p", { class: "dv-rift-note" }, "No rare results with odds from this pair."),
      data.results.length > top.length || data.moreWithOdds ? el("p", { class: "dv-rift-note" }, `…and ${data.results.length - top.length + data.moreWithOdds} more with odds.`) : null,
      data.noOdds.length
        ? el("p", { class: "dv-rift-note" }, `The rest of the time: ${data.noOdds.slice(0, 10).map((item) => item.name).join(", ")}${data.noOdds.length + data.moreNoOdds > 10 ? ` and ${data.noOdds.length + data.moreNoOdds - 10} more` : ""} (no odds on the wiki).`)
        : null,
      el("p", { class: "dv-rift-note" }, `${data.cave === "Rift" ? "Rift cave. " : data.cave === "Coop" ? "Co-op cave. " : ""}≈ ${data.assumptions}`));
  }).catch((error) => setChildren(panel, el("p", { class: "form-error" }, error.message)));
  return panel;
}

// One pair as a row: the parents (linked), its chance, and a button for its outcomes.
export function pairRow(api, pair, { targetId = null, label = null, need = null, needWhere = "" } = {}) {
  const box = el("div", { class: "dv-pair-odds" });
  let panel = null;
  const toggle = el("button", { type: "button", class: "dv-odds-toggle", "aria-expanded": "false" },
    el("span", { class: "dv-odds-chance" }, approx(pair.percent)), icon("chevron", "dv-odds-chevron"));
  toggle.setAttribute("aria-label", `What ${pairText(pair)} can hatch`);
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    toggle.setAttribute("aria-expanded", String(open));
    if (open) { panel = outcomesPanel(api, pair, targetId); box.append(panel); } else { panel?.remove(); panel = null; }
  });
  box.append(el("div", { class: "dv-pair-odds-line" },
    el("p", { class: "dv-pair-odds-text" },
      label ? el("strong", {}, `${label}: `) : null,
      pair.parents.flatMap((parent, index) => [
        index ? el("span", { class: "dv-plus", "aria-hidden": "true" }, " + ") : null,
        el("a", { class: "dv-inline-link", href: `${BASE}/dragon/${parent.id}` }, parentText(parent))
      ]),
      need?.length ? el("span", { class: "dv-rift-note" }, ` (you'd need ${need.join(" and ")}${needWhere})`) : null),
    toggle));
  return box;
}

// The whole odds block for a target: best, best with what you own, other options.
// odds: { percent, best, bestOwned, others, assumptions } from the combo payload.
export function oddsBlock(api, odds, { targetId, bestLabel = "Best pair" } = {}) {
  if (!odds?.best) return null;
  return el("div", { class: "dv-odds" },
    pairRow(api, odds.best, { targetId, label: odds.bestOwned ? "Best possible" : bestLabel, need: odds.bestOwned ? odds.best.need : null }),
    odds.bestOwned ? pairRow(api, odds.bestOwned, { targetId, label: "Best with what you own" }) : null,
    odds.others.length
      ? el("details", { class: "dv-odds-others" },
        el("summary", {}, `Other options (${odds.others.length})`),
        odds.others.map((pair) => pairRow(api, pair, { targetId, need: pair.need })))
      : null,
    el("p", { class: "dv-rift-note" }, odds.best.percent
      ? "≈ Same chance from any pair that works (the wiki's rule); pairs with fewer extra elements have fewer other results. Parent level isn't counted."
      : "The wiki gives this dragon no odds, so pairs are ranked by fewer extra elements and fewer other rare results."));
}
