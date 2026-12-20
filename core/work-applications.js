// Job applications: statuses, the "No response" rule and date helpers. Pure functions.
const { addDays, localDate } = require("./time");

const STATUSES = [
  { key: "saved", label: "Saved" },
  { key: "applied", label: "Applied" },
  { key: "assessment", label: "Online assessment" },
  { key: "interview", label: "Interview" },
  { key: "offer", label: "Offer" },
  { key: "rejected", label: "Rejected" },
  { key: "no_response", label: "No response" }
];
const STATUS_KEYS = STATUSES.map((status) => status.key);
const statusLabel = (key) => STATUSES.find((status) => status.key === key)?.label || "";
// The forward path for the one-tap button; Rejected and No response end it.
const NEXT = { saved: "applied", applied: "assessment", assessment: "interview", interview: "offer" };
const nextStatus = (key) => NEXT[key] || null;

// Only these become "No response" on their own (agreed Dec 19, 2026).
const AUTO_STATUSES = ["applied", "assessment"];
const NO_RESPONSE_CHOICES = [0, 14, 21, 30, 45, 60];

const DATE_KINDS = [
  { key: "closes", label: "Applications close" },
  { key: "interview", label: "Interview" },
  { key: "assessment", label: "Online assessment" },
  { key: "other", label: "Other" }
];
const DATE_KIND_KEYS = DATE_KINDS.map((kind) => kind.key);
const dateKindLabel = (key) => DATE_KINDS.find((kind) => kind.key === key)?.label || "Date";

const CONTACT_ROLES = [
  { key: "referred", label: "Referred me" },
  { key: "recruiter", label: "Recruiter" },
  { key: "interviewer", label: "Interviewer" },
  { key: "other", label: "Other" }
];
const CONTACT_ROLE_KEYS = CONTACT_ROLES.map((role) => role.key);

const WORK_MODES = ["remote", "hybrid", "onsite"];
const workModeLabel = (key) => ({ remote: "Remote", hybrid: "Hybrid", onsite: "On-site" })[key] || "";

// Applications to mark "No response": in an auto status, no activity for `days`
// local days, and no open date still ahead (an assessment due Friday is an update to come).
// apps: [{ id, status, last_activity_at, openDateAhead }]
function dueForNoResponse(apps, { days, today, timeZone }) {
  if (!days) return [];
  const cutoff = addDays(today, -days);
  return apps.filter((app) => AUTO_STATUSES.includes(app.status) && !app.openDateAhead &&
    localDate(timeZone, new Date(app.last_activity_at)) <= cutoff);
}

// Whole days between the last activity and today, in the user's zone.
function daysSince(instant, { today, timeZone }) {
  const from = localDate(timeZone, new Date(instant));
  const [a, b] = [from, today].map((date) => {
    const [y, m, d] = date.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  });
  return Math.max(0, Math.round((b - a) / 86400000));
}

module.exports = {
  AUTO_STATUSES,
  CONTACT_ROLES,
  CONTACT_ROLE_KEYS,
  DATE_KINDS,
  DATE_KIND_KEYS,
  NO_RESPONSE_CHOICES,
  STATUSES,
  STATUS_KEYS,
  WORK_MODES,
  dateKindLabel,
  daysSince,
  dueForNoResponse,
  nextStatus,
  statusLabel,
  workModeLabel
};
