// Work home: one tile per area.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, errorBox, loading, setChildren } from "./common.js";

function tile({ href, iconName, title, detail, urgent = false }) {
  return el("a", { class: `wk-tile${urgent ? " is-urgent" : ""}`, href },
    el("span", { class: "wk-tile-icon" }, icon(iconName)),
    el("span", { class: "wk-tile-title" }, title),
    el("span", { class: "wk-tile-detail" }, detail));
}

export async function render(root, { api, has = () => true }) {
  // One tile per Work feature that's on for this person.
  const contactsOn = has("work.contacts");
  const appsOn = has("work.applications");
  const page = el("div", { class: "wk-page" }, loading());
  root.append(page);
  let data;
  try {
    data = await api.get(`${API}/home`);
  } catch (error) {
    setChildren(page, errorBox(error));
    return;
  }
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const { sync } = data;
  setChildren(page,
    contactsOn && sync.configured && !sync.setUp
      ? el("div", { class: "card wk-notice" },
        el("p", {}, "Connect your “Networking contacts” sheet to bring in your contacts."),
        el("a", { class: "button button-primary", href: `${BASE}/setup` }, "Set up the sheet"))
      : null,
    contactsOn && !sync.configured ? el("p", { class: "card muted" }, "No Google Sheet is connected, so contacts stay in the app only. You can add one in Settings → Connections.") : null,
    el("div", { class: "wk-tiles" },
      contactsOn && tile({
        href: `${BASE}/contacts`,
        iconName: "people",
        title: "Networking",
        detail: [plural(data.contacts, "contact"), data.followUpsDue ? `${plural(data.followUpsDue, "follow-up")} due` : null].filter(Boolean).join(" · "),
        urgent: data.followUpsDue > 0
      }),
      appsOn && tile({
        href: `${BASE}/applications`,
        iconName: "briefcase",
        title: "Applications",
        detail: [data.applications.total ? `${data.applications.active} active of ${data.applications.total}` : "None yet",
          data.applications.upcoming ? `${plural(data.applications.upcoming, "date")} this week` : null].filter(Boolean).join(" · "),
        urgent: data.applications.upcoming > 0
      }),
      contactsOn && tile({ href: `${BASE}/notes`, iconName: "edit", title: "Notes", detail: data.notes ? `Main note and ${plural(data.notes, "person", "people")}` : "Questions to ask, people you met" }),
      has("work.resumes") && tile({ href: `${BASE}/resumes`, iconName: "note", title: "Make resume", detail: "One page, tailored to a job" }),
      appsOn && tile({ href: `${BASE}/accounts`, iconName: "lock", title: "Accounts", detail: "Logins for job sites" }),
      appsOn && tile({ href: `${BASE}/settings`, iconName: "settings", title: "Settings", detail: "No response, Applications tab" }),
      contactsOn && tile({ href: `${BASE}/setup`, iconName: "sync", title: "Google Sheet", detail: sync.lastError ? "Sync problem: tap to see" : sync.setUp ? "Synced with your sheet" : "Not set up yet", urgent: Boolean(sync.lastError) })
    ));
}
