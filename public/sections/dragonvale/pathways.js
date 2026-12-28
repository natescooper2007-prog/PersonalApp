// Pathways: pick a dragon, see the tree of what to breed to get there (down to
// dragons you own or can buy for DragonCash), and add the whole path.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createToast, dragonLink, errorBox, loading, ownedChip, searchBox, setChildren } from "./common.js";

const STATUS = {
  owned: ["Owned", "dv-node-owned"],
  buy: ["Buy (DragonCash)", "dv-node-buy"],
  breed: ["Breed", "dv-node-breed"],
  special: ["Can't finish this step", "dv-node-stuck"],
  loop: ["Loops back", "dv-node-stuck"],
  deep: ["Too many steps", "dv-node-stuck"]
};

function treeNode(node, depth = 0) {
  const [label, className] = STATUS[node.status] || ["", ""];
  return el("li", { class: `dv-node ${className}` },
    el("div", { class: "dv-node-card" },
      el("a", { class: "dv-node-name", href: `${BASE}/dragon/${node.id}` }, node.name),
      el("span", { class: "dv-node-status" }, label),
      node.status === "breed" ? el("span", { class: "dv-node-pair" }, `${node.parents[0].name} + ${node.parents[1].name}`) : null,
      node.status === "special" && node.lines ? el("span", { class: "dv-node-lines" }, node.lines.join(" ")) : null),
    node.parents ? el("ul", { class: "dv-tree-children" }, node.parents.map((parent) => treeNode(parent, depth + 1))) : null);
}

async function pickPage(root, { api, setTitle, setBack }) {
  setTitle("Pathways");
  setBack(BASE, "Back to DragonVale");
  const results = el("div", { class: "dv-body" },
    el("p", { class: "muted dv-hint" }, "Search for the dragon you want. The pathway works backwards to dragons you own or can buy."));
  let token = 0;
  async function search(q) {
    const mine = ++token;
    if (!q) return;
    setChildren(results, loading());
    try {
      const { dragons } = await api.get(`${API}/dragons?q=${encodeURIComponent(q)}&filter=missing`);
      if (mine !== token) return;
      setChildren(results, dragons.length
        ? el("ul", { class: "card dv-link-list" }, dragons.map((dragon) => el("li", {},
          el("a", { class: "dv-row-link", href: `${BASE}/pathways/${dragon.id}` },
            el("span", { class: "dv-row-copy" }, el("span", { class: "dv-row-name" }, dragon.name), el("span", { class: "dv-row-meta" }, dragon.elements.join(", "))),
            icon("chevron", "dv-row-chevron")))))
        : el("p", { class: "card muted" }, "No dragon you're missing matches."));
    } catch (error) {
      if (mine === token) setChildren(results, errorBox(error));
    }
  }
  root.append(el("div", { class: "dv-page" },
    searchBox({ placeholder: "Dragon you want", label: "Search for a dragon you don't own", onInput: search }),
    results));
}

async function treePage(root, { api, setTitle, setBack }, dragonId) {
  setBack(`${BASE}/pathways`, "Back to Pathways");
  const toast = createToast();
  const page = el("div", { class: "dv-page dv-pathway" }, loading());
  root.append(page, toast.node);
  let busy = false;
  let data = null;

  async function load() {
    try {
      data = await api.get(`${API}/pathway/${dragonId}`);
      setTitle(`Path to ${data.target.name}`);
      draw();
    } catch (error) {
      setChildren(page, errorBox(error));
    }
  }

  async function addAll() {
    if (busy) return;
    busy = true;
    draw();
    try {
      const result = await api.post(`${API}/pathway/${dragonId}/add`);
      toast.show(result.added.length
        ? `Added ${result.added.length} step${result.added.length === 1 ? "" : "s"} to your breeding list${result.skipped.length ? ` (${result.skipped.length} already on it)` : ""}.`
        : "Every step is already on your breeding list.");
      busy = false;
      await load();
    } catch (error) {
      toast.show(error.message, { error: true });
      busy = false;
      draw();
    }
  }

  function draw() {
    const { target, tree, complete, steps } = data;
    const toAdd = steps.filter((step) => !step.onList).length;
    setChildren(page,
      el("div", { class: "card dv-path-summary" },
        el("p", {}, target.owned ? ownedChip() : null,
          complete
            ? `${steps.length} breeding step${steps.length === 1 ? "" : "s"}, starting from dragons you own or can buy.`
            : "Part of this path can't be finished yet (see the red step below)."),
        el("button", { type: "button", class: "button button-primary dv-wide", disabled: busy || !complete || !toAdd, onclick: addAll },
          icon("plus"), toAdd ? `Add whole path (${toAdd} step${toAdd === 1 ? "" : "s"})` : "Every step is on your list"),
        toAdd && toAdd < steps.length ? el("p", { class: "muted dv-hint" }, `${steps.length - toAdd} already on your breeding list.`) : null),
      el("h2", { class: "section-heading" }, "Tree"),
      el("ul", { class: "dv-tree" }, treeNode(tree)),
      steps.length
        ? [el("h2", { class: "section-heading" }, "In order"),
          el("ol", { class: "card dv-steps" }, steps.map((step) => el("li", {},
            el("span", { class: "dv-step-name" }, step.name), " = ", step.parents.join(" + "),
            step.percent ? el("span", { class: "dv-step-chance" }, ` ≈${step.percent}`) : null,
            step.onList ? el("span", { class: "dv-tag" }, "On list") : null))),
          data.assumptions ? el("p", { class: "muted dv-rift-note" }, `≈ ${data.assumptions}`) : null]
        : null,
      el("p", { class: "muted dv-hint" }, "Pairs are suggestions from the wiki's breeding hints and the dragons you own; check traits, caves and alignment on each dragon's page."));
  }

  await load();
  return () => toast.hide();
}

export async function render(root, ctx, [dragonId]) {
  if (dragonId) return treePage(root, ctx, dragonId);
  return pickPage(root, ctx);
}
