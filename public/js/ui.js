// Small DOM helpers shared by every section view.
import { icon } from "./icons.js";

// el("p", { class: "x", onclick: fn }, "text", childNode)
export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === null || value === undefined) continue;
    if (name.startsWith("on") && typeof value === "function") {
      node.addEventListener(name.slice(2), value);
    } else if (value === true) {
      node.setAttribute(name, "");
    } else {
      node.setAttribute(name, value);
    }
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

export function emptyState({ iconName, title, text }) {
  return el("div", { class: "empty-state" },
    icon(iconName),
    el("h2", {}, title),
    text ? el("p", {}, text) : null
  );
}

// "2026-12-17" (a date the server computed in your time zone) → "Thursday, December 17".
// Formatted as UTC so the browser's own zone can't shift the day.
export function formatLocalDate(dateString, options = { weekday: "long", month: "long", day: "numeric" }) {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" })
    .format(new Date(Date.UTC(year, month - 1, day)));
}
