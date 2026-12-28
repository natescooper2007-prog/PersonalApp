// Cooking: the grocery list (shared with the recipe website) and the recipe idea board.
import { el } from "../../js/ui.js";
import { renderGrocery } from "./grocery.js";
import { renderBoard } from "./board.js";

const MODES = [
  ["grocery", "Groceries"],
  ["board", "Recipe board"]
];
const MODE_KEY = "cooking.mode";

let stylesheet = null;
function loadStylesheet() {
  stylesheet ||= new Promise((resolve) => {
    const link = el("link", { rel: "stylesheet", href: "/sections/cooking/cooking.css" });
    link.addEventListener("load", resolve);
    link.addEventListener("error", resolve);
    document.head.append(link);
  });
  return stylesheet;
}

export async function render(root, ctx) {
  await loadStylesheet();
  // Groceries (the list and/or the Sometimes lists) and the board are separate features.
  const has = ctx.has || (() => true);
  const modes = MODES.filter(([value]) => value === "board"
    ? has("cooking.board")
    : has("cooking.grocery") || has("cooking.sometimes") || has("cooking.mealplan"));
  let mode = sessionStorage.getItem(MODE_KEY) === "board" ? "board" : "grocery";
  if (!modes.some(([value]) => value === mode)) mode = modes[0]?.[0] || "none";
  let cleanup = null;

  const content = el("div", { class: "ck-content" });
  const tabs = el("div", { class: "segmented-control ck-mode-switch", role: "tablist", "aria-label": "Cooking views" });

  function show() {
    cleanup?.();
    tabs.hidden = modes.length < 2;
    tabs.replaceChildren(...modes.map(([value, label]) => el("button", {
      type: "button",
      role: "tab",
      class: `segmented-tab${mode === value ? " active" : ""}`,
      "aria-selected": mode === value ? "true" : "false",
      onclick: () => {
        if (mode === value) return;
        mode = value;
        sessionStorage.setItem(MODE_KEY, mode);
        show();
      }
    }, label)));
    content.replaceChildren();
    if (mode === "none") {
      content.append(el("p", { class: "card muted" }, "No Cooking features are on for your account."));
      cleanup = null;
      return;
    }
    cleanup = mode === "board" ? renderBoard(content, ctx) : renderGrocery(content, ctx);
  }

  root.replaceChildren(el("div", { class: "ck-page" }, tabs, content));
  show();
  return () => cleanup?.();
}
