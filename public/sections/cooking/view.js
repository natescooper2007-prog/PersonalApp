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
  let mode = sessionStorage.getItem(MODE_KEY) === "board" ? "board" : "grocery";
  let cleanup = null;

  const content = el("div", { class: "ck-content" });
  const tabs = el("div", { class: "segmented-control ck-mode-switch", role: "tablist", "aria-label": "Cooking views" });

  function show() {
    cleanup?.();
    tabs.replaceChildren(...MODES.map(([value, label]) => el("button", {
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
    cleanup = mode === "board" ? renderBoard(content, ctx) : renderGrocery(content, ctx);
  }

  root.replaceChildren(el("div", { class: "ck-page" }, tabs, content));
  show();
  return () => cleanup?.();
}
