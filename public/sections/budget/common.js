// Budget: helpers shared by its pages.
import { el } from "../../js/ui.js";

let stylesheet = null;
export function loadStylesheet() {
  stylesheet ||= new Promise((resolve) => {
    const link = el("link", { rel: "stylesheet", href: "/sections/budget/budget.css" });
    link.addEventListener("load", resolve);
    link.addEventListener("error", resolve);
    document.head.append(link);
  });
  return stylesheet;
}

export function setChildren(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}

const formatter = new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" });
// Cents -> "$12.34"; a refund shows as "−$5.50".
export const money = (cents) => formatter.format((cents || 0) / 100);

// "2026-08-03" -> "Aug 3" (UTC, so the browser's zone can't shift the day).
export function shortDate(date) {
  const [y, m, d] = date.split("-").map(Number);
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
}

const EXCLUDED_REASONS = {
  income: "money in", transfer: "transfer", card_payment: "card payment", cash: "cash",
  bank_fee: "bank fee", interest: "interest", e_transfer: "e-transfer", manual: "excluded by you",
  e_transfer_return: "returned e-transfer", reversed: "hold reversed", rewards: "rewards"
};
// Why a row is where it is.
export function reasonLabel(t) {
  if (t.bucket === "excluded") return { text: EXCLUDED_REASONS[t.excludedReason] || "excluded" };
  switch (t.classifiedBy) {
    case "obvious": return { text: "auto: obvious merchant", auto: true };
    case "suggested": return { text: "auto: suggested", auto: true };
    case "rule": return { text: "your rule" };
    case "bootstrap": return { text: "from your sheet" };
    case "sheet": return { text: "changed in sheet" };
    case "manual": return { text: "just this" };
    default: return t.eTransfer ? { text: "e-transfer" } : null;
  }
}

export function statusLine() {
  const node = el("p", { class: "bg-status", role: "status", "aria-live": "polite" });
  return {
    node,
    show(text, { error = false } = {}) {
      node.textContent = text || "";
      node.classList.toggle("is-error", error);
    }
  };
}

// New category: name + Necessary / Unnecessary. Goes at the end of the sheet's columns.
export function categoryForm(api, { onSaved, status }) {
  const name = el("input", { type: "text", class: "form-control", maxlength: "60", placeholder: "e.g. Gym", "aria-label": "Category name", autocomplete: "off" });
  let necessary = true;
  const kinds = el("div", { class: "segmented-control bg-scope", role: "group", "aria-label": "Necessary or Unnecessary" });
  for (const [value, label] of [[true, "Necessary"], [false, "Unnecessary"]]) {
    const button = el("button", { type: "button", class: `segmented-tab${value === necessary ? " active" : ""}`, "aria-pressed": String(value === necessary) }, label);
    button.addEventListener("click", () => {
      necessary = value;
      for (const b of kinds.children) {
        b.classList.toggle("active", b === button);
        b.setAttribute("aria-pressed", String(b === button));
      }
    });
    kinds.append(button);
  }
  const add = el("button", { type: "submit", class: "button button-primary" }, "Add category");
  const form = el("form", { class: "bg-add-form", novalidate: true }, name, kinds, add);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    add.disabled = true;
    try {
      const { category } = await api.post("/api/budget/categories", { name: name.value, necessary });
      name.value = "";
      await onSaved(category.name);
    } catch (error) {
      status.show(error.message, { error: true });
    } finally {
      add.disabled = false;
    }
  });
  return form;
}
