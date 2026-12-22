// Work: pieces shared by its pages.
import { el, formatLocalDate } from "../../js/ui.js";
import { icon } from "../../js/icons.js";

export const BASE = "/work";
export const API = "/api/work";

let stylesheet = null;
export function loadStylesheet() {
  stylesheet ||= new Promise((resolve) => {
    const link = el("link", { rel: "stylesheet", href: "/sections/work/work.css" });
    link.addEventListener("load", resolve);
    link.addEventListener("error", resolve);
    document.head.append(link);
  });
  return stylesheet;
}

export function setChildren(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}

export const STAGES = [
  ["prospect", "Prospects"],
  ["reach_out", "To reach out"],
  ["conversation", "In conversation"],
  ["done", "Done"]
];
export const stageLabel = (key) => STAGES.find(([id]) => id === key)?.[1] || "";
export const nextStage = (key) => STAGES[STAGES.findIndex(([id]) => id === key) + 1]?.[0] || null;

export const KINDS = [
  ["call", "Call"],
  ["message", "Message"],
  ["coffee", "Coffee chat"],
  ["event", "Event"],
  ["email", "Email"],
  ["other", "Other"]
];
export const kindLabel = (key) => (key === "sheet" ? "From the sheet" : KINDS.find(([id]) => id === key)?.[1] || "Note");

export const shortDate = (date) => formatLocalDate(date, { month: "short", day: "numeric", year: "numeric" });

export const loading = (text = "Loading…") => el("p", { class: "muted wk-loading", role: "status" }, text);
export const errorBox = (error) => el("p", { class: "form-error wk-error", role: "alert" }, error.message || String(error));

// "Follow up Dec 18" in red when overdue, amber when due today.
export function followUpTag(contact) {
  if (!contact.nextFollowUp) return null;
  const label = contact.followUp === "overdue" ? `Overdue · ${shortDate(contact.nextFollowUp)}`
    : contact.followUp === "today" ? "Follow up today" : `Follow up ${shortDate(contact.nextFollowUp)}`;
  return el("span", { class: `wk-tag wk-follow is-${contact.followUp}` }, icon("calendar"), label);
}

// How long ago the last sync was, in words.
export function syncedAgo(iso, now = Date.now()) {
  if (!iso) return "never";
  const minutes = Math.round((now - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

// One message above the bottom nav, with an optional action.
export function createToast() {
  const text = el("span", { class: "wk-toast-text" });
  const action = el("button", { type: "button", class: "wk-toast-action", hidden: true });
  const node = el("div", { class: "wk-toast", role: "status", hidden: true }, text, action);
  let timer = null;
  let handler = null;
  action.addEventListener("click", () => { const run = handler; hide(); run?.(); });
  function hide() { clearTimeout(timer); node.hidden = true; handler = null; }
  return {
    node,
    hide,
    show(message, { actionLabel = null, onAction = null, error = false, ms = 5000 } = {}) {
      clearTimeout(timer);
      text.textContent = message;
      node.classList.toggle("is-error", error);
      handler = onAction;
      action.hidden = !actionLabel;
      action.textContent = actionLabel || "";
      node.hidden = false;
      timer = setTimeout(hide, ms);
    }
  };
}

// Saves a textarea about a second after typing stops, and right away on flush()
// (leaving the page). status: a node that says Saving…, Saved, or what went wrong.
export function createAutosave(textarea, save, { delay = 900 } = {}) {
  const status = el("span", { class: "muted wk-hint wk-save-status", role: "status" });
  let timer = null;
  let saved = textarea.value;
  let running = Promise.resolve();
  function run() {
    clearTimeout(timer);
    timer = null;
    const value = textarea.value;
    if (value === saved) return running;
    status.textContent = "Saving…";
    running = running.then(async () => {
      try {
        await save(value);
        saved = value;
        status.textContent = textarea.value === saved ? "Saved" : "Saving…";
        status.classList.remove("form-error");
      } catch (error) {
        status.textContent = `Not saved: ${error.message}`;
        status.classList.add("form-error");
      }
    });
    return running;
  }
  textarea.addEventListener("input", () => {
    clearTimeout(timer);
    status.textContent = "Editing…";
    timer = setTimeout(run, delay);
  });
  textarea.addEventListener("blur", run);
  const onHide = () => { run(); };
  window.addEventListener("pagehide", onHide);
  return {
    status,
    flush: run,
    pending: () => textarea.value !== saved,
    dispose() {
      window.removeEventListener("pagehide", onHide);
      return run();
    }
  };
}

// ---- Job applications (part 2) ----

export const STATUSES = [
  ["saved", "Saved"],
  ["applied", "Applied"],
  ["assessment", "Online assessment"],
  ["interview", "Interview"],
  ["offer", "Offer"],
  ["rejected", "Rejected"],
  ["no_response", "No response"]
];
export const statusLabel = (key) => STATUSES.find(([id]) => id === key)?.[1] || "";
const NEXT_STATUS = { saved: "applied", applied: "assessment", assessment: "interview", interview: "offer" };
export const nextStatus = (key) => NEXT_STATUS[key] || null;

export const DATE_KINDS = [
  ["closes", "Applications close"],
  ["interview", "Interview"],
  ["assessment", "Online assessment"],
  ["other", "Other"]
];
export const dateKindLabel = (key) => DATE_KINDS.find(([id]) => id === key)?.[1] || "Date";

export const CONTACT_ROLES = [
  ["referred", "Referred me"],
  ["recruiter", "Recruiter"],
  ["interviewer", "Interviewer"],
  ["other", "Other"]
];
export const contactRoleLabel = (key) => CONTACT_ROLES.find(([id]) => id === key)?.[1] || "";

export const WORK_MODES = [["remote", "Remote"], ["hybrid", "Hybrid"], ["onsite", "On-site"]];
export const workModeLabel = (key) => WORK_MODES.find(([id]) => id === key)?.[1] || "";

export const NO_RESPONSE_CHOICES = [0, 14, 21, 30, 45, 60];

// A labelled form field.
export function field(label, input, hint = null) {
  const id = `wk-f-${Math.random().toString(36).slice(2, 8)}`;
  input.id = id;
  return el("div", { class: "wk-field" }, el("label", { class: "wk-label", for: id }, label), input, hint ? el("p", { class: "muted wk-hint" }, hint) : null);
}

export function daysAgo(days) {
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

// "Interview Dec 29, 10:00".
export function dateText(entry) {
  if (!entry) return "";
  return `${dateKindLabel(entry.kind)} ${shortDate(entry.date)}${entry.time ? `, ${entry.time}` : ""}`;
}

export function statusChip(status) {
  return el("span", { class: `wk-status is-${status}` }, statusLabel(status));
}
