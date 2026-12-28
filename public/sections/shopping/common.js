// Shopping: shared helpers for the price display, legend and stylesheet.
import { el } from "../../js/ui.js";

let stylesheet = null;
export function loadStylesheet() {
  stylesheet ||= new Promise((resolve) => {
    const link = el("link", { rel: "stylesheet", href: "/sections/shopping/shopping.css" });
    link.addEventListener("load", resolve);
    link.addEventListener("error", resolve);
    document.head.append(link);
  });
  return stylesheet;
}

export function setChildren(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}

// The legend's top step (for the dim "$" after a price), at least the price itself.
export function topTier(legend, tier = 0) {
  return Math.max(Math.ceil(tier || 0), ...(legend || []).map((row) => Math.ceil(row.tier)), 1);
}

export function legendRow(legend, tier) {
  if (tier === null || tier === undefined) return null;
  return (legend || []).find((row) => row.tier === tier) || null;
}

// "$$½" in words for screen readers, with the legend's range when there is one.
export function priceWords(tier, legend) {
  if (tier === null || tier === undefined) return "No price yet";
  const whole = Math.floor(tier);
  const name = `${whole}${tier % 1 ? " and a half" : ""} dollar sign${whole === 1 && !(tier % 1) ? "" : "s"}`;
  const row = legendRow(legend, tier);
  return row?.label ? `${name}, ${row.label}` : name;
}

// Filled "$" for the price, a half-filled one for a half step, dim ones up to the legend's top.
export function priceMark(tier, legend, { size = "" } = {}) {
  if (tier === null || tier === undefined) {
    return el("span", { class: `sh-price is-none${size ? ` is-${size}` : ""}`, "aria-label": "No price yet" }, "—");
  }
  const top = topTier(legend, tier);
  const whole = Math.floor(tier);
  const half = tier % 1 !== 0;
  const marks = [];
  for (let step = 1; step <= top; step += 1) {
    const state = step <= whole ? "is-on" : half && step === whole + 1 ? "is-half" : "is-off";
    marks.push(el("span", { class: `sh-dollar ${state}`, "aria-hidden": "true" }, "$"));
  }
  return el("span", { class: `sh-price${size ? ` is-${size}` : ""}`, role: "img", "aria-label": priceWords(tier, legend) }, marks);
}

// "$$" or "$$½" as plain text (selects and the review screen).
export function tierText(tier) {
  if (tier === null || tier === undefined) return "No price";
  return "$".repeat(Math.floor(tier)) + (tier % 1 ? "½" : "");
}

// Every step a price can take: the legend's tiers, the halves between them, up to its top.
export function tierChoices(legend, current = null) {
  const top = Math.max(topTier(legend), Math.ceil(current || 0));
  const out = [];
  for (let step = 1; step <= top; step += 0.5) out.push(step);
  return out;
}

export const STATUS_LABELS = { no_details: "No details yet", partial: "Unfinished note" };
