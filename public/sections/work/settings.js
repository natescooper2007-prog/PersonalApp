// Work settings: when an application becomes "No response", and the sheet's Applications tab.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, NO_RESPONSE_CHOICES, createToast, errorBox, field, loading, setChildren, syncedAgo } from "./common.js";

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Work settings");
  setBack(BASE, "Back to Work");
  const toast = createToast();
  const page = el("div", { class: "wk-page" }, loading());
  root.append(page, toast.node);
  let data;
  let busy = false;
  let disposed = false;

  async function act(request, success) {
    if (busy) return;
    busy = true;
    draw();
    try {
      data = await request();
      toast.show(success);
    } catch (error) {
      toast.show(error.message, { error: true, ms: 8000 });
      try { data = await api.get(`${API}/applications`); } catch { /* keep the last state */ }
    } finally {
      busy = false;
      if (!disposed) draw();
    }
  }

  function draw() {
    const days = el("select", { class: "form-control", disabled: busy },
      NO_RESPONSE_CHOICES.map((value) => el("option", { value: String(value), selected: value === data.settings.noResponseDays },
        value ? `After ${value} days` : "Never")));
    days.addEventListener("change", () => act(() => api.put(`${API}/applications-settings`, { noResponseDays: Number(days.value) }),
      Number(days.value) ? `“No response” after ${days.value} days.` : "Applications won't be marked “No response”."));
    const { mirror } = data;
    setChildren(page,
      el("section", { class: "card wk-form" },
        el("h2", { class: "wk-card-title" }, "No response"),
        field("Mark as “No response”", days,
          "Applied and Online assessment applications with no update for this long. Not if a date (like an assessment deadline) is still ahead. You can change the status back any time."),
        el("p", { class: "muted wk-hint" }, `${data.statuses.find((s) => s.key === "no_response").count} marked “No response” now.`)),
      el("section", { class: "card wk-form" },
        el("h2", { class: "wk-card-title" }, "Applications tab"),
        !mirror.configured
          ? el("p", { class: "muted" }, "No Google Sheet is connected. ", el("a", { href: "/settings/connections" }, "Add yours in Settings → Connections"), ".")
          : [
            el("p", { class: "wk-hint" }, "Applications sync both ways with the “Applications” tab. A row you add there (with a Company and Role) comes into the app, and a cell you change there wins over the app. Next date, Contacts and Last activity are filled in by the app; anything typed there is moved into Notes. Rows are never deleted. The tab is read when you open Applications, every 10 minutes, and on Update now."),
            el("p", { class: mirror.lastError ? "wk-hint wk-warn" : "muted wk-hint" },
              mirror.lastError ? `Last try failed: ${mirror.lastError}` : `Last updated ${syncedAgo(mirror.lastSyncAt)}.`),
            el("button", {
              type: "button", class: "button button-secondary", disabled: busy,
              onclick: () => act(() => api.post(`${API}/applications/sync`), "Applications tab is up to date.")
            }, icon("sync"), "Update now")
          ]),
      el("section", { class: "card wk-form" },
        el("h2", { class: "wk-card-title" }, "Networking contacts sheet"),
        el("a", { class: "button button-secondary", href: `${BASE}/setup` }, icon("sync"), "Sheet sync and setup")));
  }

  try {
    data = await api.get(`${API}/applications`);
  } catch (error) {
    setChildren(page, errorBox(error));
    return () => toast.hide();
  }
  draw();
  return () => { disposed = true; toast.hide(); };
}
