// Settings view: account details and log out. Later steps add course nicknames and
// connected accounts (Google, Strava).
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";

export function render(root, { session, api }) {
  const logout = async () => {
    await api.post("/api/auth/logout").catch(() => null);
    location.replace("/login");
  };

  root.append(
    el("h2", { class: "section-heading" }, "Account"),
    el("div", { class: "card detail-card" },
      el("div", { class: "detail-row" }, el("span", {}, "Username"), el("span", {}, session.user.username)),
      el("div", { class: "detail-row" }, el("span", {}, "Time zone"), el("span", {}, session.user.timeZone))
    ),
    el("h2", { class: "section-heading" }, "Session"),
    el("ul", { class: "link-list" },
      el("li", {},
        el("button", { type: "button", class: "danger", onclick: logout },
          icon("logout"), el("span", {}, "Log out")
        )
      )
    )
  );
}
