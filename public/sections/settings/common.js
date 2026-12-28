// Shared bits for the Settings pages.
import { el } from "../../js/ui.js";

let stylesheet = null;
export function loadSettingsStyles() {
  stylesheet ||= new Promise((resolve) => {
    const link = el("link", { rel: "stylesheet", href: "/sections/settings/settings.css" });
    link.addEventListener("load", resolve);
    link.addEventListener("error", resolve);
    document.head.append(link);
  });
  return stylesheet;
}

export function setChildren(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}

let fieldCount = 0;
// A labelled input with an optional hint underneath.
export function field(label, input, hint = null) {
  fieldCount += 1;
  input.id ||= `st-f-${fieldCount}`;
  return el("div", { class: "st-field" },
    el("label", { class: "st-label", for: input.id }, label),
    input,
    hint ? el("p", { class: "muted st-hint" }, hint) : null);
}

export function input(attributes) {
  return el("input", { class: "form-control", autocomplete: "off", spellcheck: "false", ...attributes });
}

// "Just now", "5 min ago", "Dec 3, 14:05".
export function when(value) {
  if (!value) return "never";
  const date = new Date(value);
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// A status line under a form: "Saved", "Checking…", or an error.
export function statusLine() {
  const node = el("p", { class: "st-status", role: "status", hidden: true });
  return {
    node,
    show(message, { error = false } = {}) {
      node.textContent = message;
      node.classList.toggle("is-error", error);
      node.setAttribute("role", error ? "alert" : "status");
      node.hidden = !message;
    },
    clear() {
      node.hidden = true;
      node.textContent = "";
    }
  };
}

// "12 of 100 calls" with a bar and the per-feature counts.
export function monthUsage(usage) {
  const share = usage.cap ? Math.min(1, usage.used / usage.cap) : 1;
  const bar = el("div", { class: "st-meter-fill" });
  bar.dataset.level = share >= 1 ? "full" : share >= 0.8 ? "high" : "ok";
  // Width in 5% steps through a class, since inline styles aren't allowed (CSP).
  bar.classList.add(`st-w${Math.round(share * 20) * 5}`);
  const used = usage.byFeature.filter((entry) => entry.calls > 0);
  return el("div", { class: "card st-usage" },
    el("div", { class: "st-usage-head" },
      el("strong", {}, `${usage.used} of ${usage.cap} calls`),
      el("span", { class: "muted" }, usage.left ? `${usage.left} left` : "Limit reached")),
    el("div", { class: "st-meter", role: "img", "aria-label": `${usage.used} of ${usage.cap} Claude calls used this month` }, bar),
    used.length
      ? el("ul", { class: "st-usage-list" }, used.map((entry) => el("li", {}, el("span", {}, entry.label), el("span", { class: "muted" }, String(entry.calls)))))
      : el("p", { class: "muted st-hint" }, "No Claude calls yet this month."),
    el("p", { class: "muted st-hint" }, "Syllabus reading, email deadlines, course review, grocery sorting, job quick add and resume picking each count as calls. The count starts again on the 1st."));
}
