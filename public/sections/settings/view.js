import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { coursesSection } from "./courses.js";

function garminStatusCard(status) {
  if (!status) {
    return el("p", { class: "muted" }, "Garmin status is unavailable right now.");
  }
  if (!status.configured) {
    return el("p", { class: "muted" }, "Not set up. Add GARMIN_API_KEY to the server environment.");
  }
  const rows = [
    el("div", { class: "detail-row" },
      el("span", {}, "Last synced"),
      el("span", {}, status.lastSyncedAt ? new Date(status.lastSyncedAt).toLocaleString() : "Never")
    )
  ];
  return el("div", {},
    status.error
      ? el("p", { class: "view-error", role: "alert" },
          status.error === "key_invalid"
            ? `${status.message} Create a new key on Garmin Connect (Settings, Personal API Token) and update GARMIN_API_KEY.`
            : status.message)
      : null,
    el("div", { class: "card detail-card" }, rows)
  );
}

function recipeSiteCard(status) {
  if (!status) return el("p", { class: "muted" }, "Recipe site status is unavailable right now.");
  if (!status.configured) return el("p", { class: "muted" }, status.message);
  if (!status.connected) return el("p", { class: "view-error", role: "alert" }, status.message);
  return el("div", { class: "card detail-card" },
    el("div", { class: "detail-row" }, el("span", {}, "Grocery list"), el("span", {}, "Connected")),
    el("div", { class: "detail-row" }, el("span", {}, "Items on the list"), el("span", {}, String(status.itemCount)))
  );
}

export async function render(root, { session, api }) {
  let courses;
  let calendarWarning = "";
  const garminStatus = api.get("/api/workouts/garmin/status").catch(() => null);
  const recipeStatus = api.get("/api/cooking/status").catch(() => null);
  try {
    const result = await api.get("/api/school/calendar/classes");
    courses = result.courses;
    calendarWarning = result.calendarWarning || "";
  } catch (error) {
    root.append(el("p", { class: "view-error", role: "alert" }, error.message));
    return;
  }

  root.append(...[
    el("h2", { class: "section-heading" }, "Account"),
    el("div", { class: "card detail-card" },
      el("div", { class: "detail-row" }, el("span", {}, "Username"), el("span", {}, session.user.username)),
      el("div", { class: "detail-row" }, el("span", {}, "Time zone"), el("span", {}, session.user.timeZone))
    ),
    el("h2", { class: "section-heading" }, "School courses"),
    el("p", { class: "muted" }, "Course names and aliases are private to your account. Courses from Brightspace and Google Calendar are matched by course code; new ones are checked by Claude before they're added."),
    coursesSection({ api, courses, calendarWarning }),
    el("h2", { class: "section-heading" }, "Garmin"),
    garminStatusCard(await garminStatus),
    el("h2", { class: "section-heading" }, "Recipe site"),
    recipeSiteCard(await recipeStatus),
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
