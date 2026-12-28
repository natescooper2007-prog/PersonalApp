// Settings: your account, connections, which of your features you see, and School courses.
//   /settings              overview
//   /settings/account      password, time zone, log out everywhere, download, delete
//   /settings/connections  Brightspace, Google Calendar, Gmail, Garmin, recipe site, sheets, portfolio
//   /settings/sections     hide features you were given; your bottom bar
//   /settings/courses      School course names (when School is on)
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { coursesSection } from "./courses.js";
import { renderAccount } from "./account.js";
import { renderConnections } from "./connections.js";
import { renderSections } from "./sections.js";
import { loadSettingsStyles, monthUsage } from "./common.js";

function linkRow(href, iconName, label, extra = {}) {
  return el("li", {}, el("a", { href, ...extra }, icon(iconName), el("span", {}, label), icon("chevron", "chevron")));
}

async function renderOverview(root, { session, api }) {
  const on = new Set(session.features || []);
  const usage = await api.get("/api/settings/usage").catch(() => null);
  root.append(...[
    el("h2", { class: "section-heading" }, "Account"),
    el("div", { class: "card detail-card" },
      el("div", { class: "detail-row" }, el("span", {}, "Username"), el("span", {}, session.user.username)),
      el("div", { class: "detail-row" }, el("span", {}, "Time zone"), el("span", {}, session.user.timeZone.replace(/_/g, " ")))
    ),
    el("ul", { class: "link-list st-links" },
      linkRow("/settings/account", "lock", "Account and your data"),
      linkRow("/settings/connections", "link", "Connections"),
      linkRow("/settings/sections", "more", "Sections"),
      on.has("school") ? linkRow("/settings/courses", "school", "School courses") : null,
      el("li", {}, el("a", { href: "/privacy" }, icon("info"), el("span", {}, "Privacy"), icon("chevron", "chevron")))
    ),
    usage ? el("h2", { class: "section-heading" }, "Claude this month") : null,
    usage ? monthUsage(usage) : null,
    el("h2", { class: "section-heading" }, "Session"),
    el("ul", { class: "link-list" },
      el("li", {},
        el("button", { type: "button", class: "danger", onclick: async () => {
          await api.post("/api/auth/logout").catch(() => null);
          location.replace("/login");
        } }, icon("logout"), el("span", {}, "Log out"))
      )
    )
  ].filter(Boolean));
}

async function renderCourses(root, { api, setTitle, setBack }) {
  setTitle("School courses");
  setBack("/settings", "Back to Settings");
  try {
    const result = await api.get("/api/school/calendar/classes");
    root.append(
      el("p", { class: "muted st-intro" }, "Course names and aliases are private to your account. Courses from Brightspace and Google Calendar are matched by course code; new ones are checked by Claude before they're added."),
      coursesSection({ api, courses: result.courses, calendarWarning: result.calendarWarning || "" })
    );
  } catch (error) {
    root.append(el("p", { class: "view-error", role: "alert" }, error.message));
  }
}

export async function render(root, ctx) {
  await loadSettingsStyles();
  const page = (ctx.subpath || "").replace(/\/+$/, "");
  if (page === "/account") return renderAccount(root, ctx);
  if (page === "/connections") return renderConnections(root, ctx);
  if (page === "/sections") return renderSections(root, ctx);
  if (page === "/courses") return renderCourses(root, ctx);
  if (page) {
    ctx.navigate("/settings", { replace: true });
    return undefined;
  }
  return renderOverview(root, ctx);
}
