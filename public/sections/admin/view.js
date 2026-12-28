// Admin (owners only):
//   /admin              invite people, the accounts list (search), the default Claude cap
//   /admin/users/<id>   one person: their features, bottom bar, cap, disable, delete
//   /admin/features     "only for selected users" per feature, and who has each one
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { field, input, loadSettingsStyles, setChildren, statusLine, when } from "../settings/common.js";

const API = "/api/admin";
const INVITE_LABELS = { open: "Open", used: "Used", expired: "Expired", revoked: "Revoked" };

export function shortDate(value) {
  return value ? new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
}

export async function render(root, ctx) {
  await loadSettingsStyles();
  const page = (ctx.subpath || "").replace(/\/+$/, "");
  const user = /^\/users\/(\d{1,18})$/.exec(page);
  if (user) return (await import("./user.js")).renderUser(root, ctx, user[1]);
  if (page === "/features") return (await import("./features.js")).renderFeatures(root, ctx);
  if (page) {
    ctx.navigate("/admin", { replace: true });
    return undefined;
  }
  return renderIndex(root, ctx);
}

async function renderIndex(root, { api }) {
  const view = el("div", { class: "st-admin" });
  const status = statusLine();
  root.append(status.node, view);
  let data;
  let link = null;
  let query = "";

  try {
    data = await api.get(API);
  } catch (error) {
    status.show(error.message, { error: true });
    return;
  }

  async function act(request, message) {
    try {
      data = await request();
      status.show(message);
    } catch (error) {
      status.show(error.message, { error: true });
    }
    draw();
  }

  function inviteCard() {
    const note = input({ type: "text", maxlength: "200", placeholder: "e.g. for Sam" });
    const form = el("form", { class: "card st-form" },
      el("h2", { class: "st-card-title" }, "Invite someone"),
      el("p", { class: "st-hint" }, "Make a link and send it yourself (text or email). It works once, for 7 days. New accounts start with each feature's default; change theirs here afterwards."),
      field("Note (optional, only you see it)", note),
      el("button", { type: "submit", class: "button button-primary" }, icon("plus"), el("span", {}, "Make an invite link")),
      link ? el("div", { class: "st-share" },
        el("p", { class: "st-hint" }, "Copy it now: it isn't shown again."),
        el("code", { class: "st-code" }, link),
        (() => {
          const copy = el("button", { type: "button", class: "button button-secondary st-copy" }, icon("copy"), el("span", {}, "Copy link"));
          copy.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(link);
              copy.lastChild.textContent = "Copied";
            } catch {
              copy.lastChild.textContent = "Select and copy it";
            }
          });
          return copy;
        })()) : null);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const result = await api.post(`${API}/invites`, { note: note.value });
        link = result.link;
        data = result;
        status.clear();
      } catch (error) {
        status.show(error.message, { error: true });
      }
      draw();
    });
    return form;
  }

  function invitesCard() {
    if (!data.invites.length) return null;
    return el("section", { class: "card st-form" },
      el("h2", { class: "st-card-title" }, "Invites"),
      el("ul", { class: "st-rows" }, data.invites.map((invite) => el("li", { class: "st-row" },
        el("div", { class: "st-row-text" },
          el("strong", {}, invite.note || "Invite"),
          el("span", { class: "muted" }, [
            INVITE_LABELS[invite.status],
            invite.status === "used" && invite.usedBy ? `by ${invite.usedBy}` : null,
            invite.status === "open" ? `until ${shortDate(invite.expiresAt)}` : `made ${shortDate(invite.createdAt)}`
          ].filter(Boolean).join(" · "))),
        invite.status === "open"
          ? el("button", {
            type: "button",
            class: "button button-secondary st-small",
            onclick: () => act(() => api.post(`${API}/invites/${invite.id}/revoke`), "Invite revoked.")
          }, "Revoke")
          : null))));
  }

  const list = el("ul", { class: "st-users" });
  function drawUsers() {
    const q = query.trim().toLowerCase();
    const shown = data.users.filter((user) => !q || user.username.includes(q));
    setChildren(list, shown.length ? shown.map((user) => el("li", {},
      el("a", { class: "st-user-link", href: `/admin/users/${encodeURIComponent(user.id)}` },
        el("span", { class: "st-row-text" },
          el("strong", {}, user.username, user.id === data.me ? " (you)" : ""),
          el("span", { class: "muted" }, [
            user.role === "owner" ? "Owner" : "Member",
            user.disabled ? "Disabled" : null,
            `joined ${shortDate(user.createdAt)}`,
            `active ${when(user.lastSeenAt)}`
          ].filter(Boolean).join(" · ")),
          el("span", { class: "muted" }, [
            `${user.features} feature${user.features === 1 ? "" : "s"}`,
            user.hiddenCount ? `${user.hiddenCount} hidden by them` : null,
            `Claude ${user.used} of ${user.cap}`
          ].filter(Boolean).join(" · "))),
        icon("chevron", "chevron")))) : el("li", { class: "muted st-empty" }, "No account matches."));
  }

  function usersCard() {
    const search = input({ type: "search", placeholder: "Search by username", "aria-label": "Search accounts", value: query });
    search.addEventListener("input", () => { query = search.value; drawUsers(); });
    drawUsers();
    return el("section", { class: "card st-form" },
      el("h2", { class: "st-card-title" }, "Accounts"),
      data.users.length > 1 ? search : null,
      list);
  }

  function defaultCapCard() {
    const cap = input({ type: "number", min: "0", max: "100000", inputmode: "numeric", value: String(data.defaultCap) });
    return el("form", {
      class: "card st-form",
      onsubmit: (event) => {
        event.preventDefault();
        act(() => api.put(`${API}/default-cap`, { cap: Number(cap.value) }), "Default cap saved.");
      }
    },
    el("h2", { class: "st-card-title" }, "Claude cap"),
    field("Default calls per person per month", cap, "Members use this unless you set their own. Owners default to 1,000."),
    el("button", { type: "submit", class: "button button-secondary" }, "Save default"));
  }

  function draw() {
    setChildren(view,
      inviteCard(),
      invitesCard(),
      usersCard(),
      el("ul", { class: "link-list st-links" },
        el("li", {}, el("a", { href: "/admin/features" }, icon("lock"), el("span", {}, "Features: who has what"), icon("chevron", "chevron")))),
      defaultCapCard());
  }
  draw();
}
