// Accounts: logins made for job applications, A to Z by site. Passwords stay on
// the server until Show or Copy is tapped; the sheet's Accounts tab has no passwords.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createToast, errorBox, loading, setChildren, syncedAgo } from "./common.js";
import { copyText, createReveals, fetchPassword } from "./passwords.js";

const LIST = `${BASE}/accounts`;

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Accounts");
  setBack(BASE, "Back to Work");
  const toast = createToast();
  const state = { data: null, q: "", busy: null, syncing: false };
  let disposed = false;
  const reveals = createReveals(() => draw());

  const syncLine = el("div", { class: "wk-sync-line" });
  const searchInput = el("input", {
    type: "search", class: "form-control wk-search-input", placeholder: "Search accounts", "aria-label": "Search accounts",
    autocomplete: "off", enterkeyhint: "search"
  });
  const list = el("div", { class: "wk-accounts-list" });
  const page = el("div", { class: "wk-page wk-accounts" },
    syncLine,
    el("div", { class: "wk-toolbar" },
      el("label", { class: "wk-search" }, icon("search"), searchInput),
      el("a", { class: "button button-primary wk-add-button", href: `${LIST}/new` }, icon("plus"), "Add")),
    list);
  root.append(el("div", {}, loading()), toast.node);
  searchInput.addEventListener("input", () => { state.q = searchInput.value.trim().toLowerCase(); draw(); });

  async function load() {
    try {
      state.data = await api.get(`${API}/accounts`);
    } catch (error) {
      root.replaceChildren(errorBox(error), toast.node);
      return;
    }
    if (disposed) return;
    if (root.firstChild !== page) root.replaceChildren(page, toast.node);
    draw();
  }

  async function syncNow() {
    if (state.syncing) return;
    state.syncing = true;
    draw();
    try {
      state.data = await api.post(`${API}/accounts/sync`);
      toast.show("Accounts tab is up to date.");
    } catch (error) {
      toast.show(error.message, { error: true, ms: 8000 });
    } finally {
      state.syncing = false;
      if (!disposed) draw();
    }
  }

  async function withPassword(account, action) {
    if (state.busy) return;
    state.busy = account.id;
    draw();
    try {
      await action(await fetchPassword(api, account.id));
    } catch (error) {
      toast.show(error.message, { error: true });
    } finally {
      state.busy = null;
      if (!disposed) draw();
    }
  }

  const copyPassword = (account) => withPassword(account, async (password) => {
    await copyText(password, { clearAfter: true });
    toast.show(`Password for ${account.site} copied. It's cleared from the clipboard in 30 seconds.`);
  });

  async function copyUsername(account) {
    try {
      await copyText(account.username);
      toast.show("Username copied.");
    } catch (error) {
      toast.show(error.message, { error: true });
    }
  }

  function card(account) {
    const shown = reveals.get(account.id);
    return el("li", { class: "card wk-account" },
      el("div", { class: "wk-account-top" },
        el("a", { class: "wk-card-main", href: `${LIST}/${account.id}` },
          el("span", { class: "wk-card-name" }, account.site),
          account.application ? el("span", { class: "wk-card-via" }, `${account.application.role} at ${account.application.company}`) : null),
        account.url ? el("a", { class: "wk-icon-link", href: account.url, target: "_blank", rel: "noopener noreferrer", "aria-label": `Open ${account.site}` }, icon("external")) : null),
      account.username ? el("div", { class: "wk-secret-row" },
        el("span", { class: "wk-secret-label" }, "User"),
        el("span", { class: "wk-secret-value" }, account.username),
        el("button", { type: "button", class: "wk-icon-button", "aria-label": `Copy the username for ${account.site}`, onclick: () => copyUsername(account) }, icon("copy"))) : null,
      account.hasPassword ? el("div", { class: "wk-secret-row" },
        el("span", { class: "wk-secret-label" }, "Password"),
        el("span", { class: `wk-secret-value${shown ? " is-shown" : ""}` }, shown ?? "••••••••••"),
        el("button", {
          type: "button", class: "wk-icon-button", disabled: state.busy === account.id,
          "aria-label": shown ? `Hide the password for ${account.site}` : `Show the password for ${account.site}`,
          onclick: () => (shown ? reveals.hide(account.id) : withPassword(account, (password) => reveals.show(account.id, password)))
        }, icon(shown ? "eyeOff" : "eye")),
        el("button", {
          type: "button", class: "wk-icon-button", disabled: state.busy === account.id,
          "aria-label": `Copy the password for ${account.site}`, onclick: () => copyPassword(account)
        }, icon("copy")))
        : el("p", { class: "muted wk-hint" }, "No password saved."));
  }

  function draw() {
    if (disposed || !state.data) return;
    const { accounts, mirror, passwords } = state.data;
    if (!mirror.configured) setChildren(syncLine, el("span", { class: "muted" }, "Not linked to a Google Sheet."));
    else {
      setChildren(syncLine,
        el("span", { class: mirror.lastError ? "wk-sync-text is-error" : "wk-sync-text muted" },
          state.syncing ? "Updating the Accounts tab…" : mirror.lastError ? `Sheet problem: ${mirror.lastError}`
            : mirror.lastSyncAt ? `Accounts tab updated ${syncedAgo(mirror.lastSyncAt)} (no passwords)` : "Listed in an Accounts tab in your sheet (no passwords)"),
        el("button", { type: "button", class: "wk-text-button", disabled: state.syncing, onclick: syncNow }, icon("sync"), "Sync now"));
    }
    const shown = accounts.filter((account) => !state.q || [account.site, account.username, account.notes, account.application?.company, account.application?.role]
      .filter(Boolean).join(" ").toLowerCase().includes(state.q));
    setChildren(list,
      passwords ? null : el("p", { class: "card wk-hint wk-warn" }, "Passwords can't be saved: TOKEN_ENCRYPTION_KEY isn't set on the server. Sites and usernames still work."),
      !accounts.length
        ? el("div", { class: "card wk-empty-all" },
          el("p", {}, "No accounts yet. When a job site makes you sign up, save the login here. The password is stored encrypted, and the sheet only lists the site and username."),
          el("a", { class: "button button-primary", href: `${LIST}/new` }, icon("plus"), "Add an account"))
        : shown.length ? el("ul", { class: "wk-card-list" }, shown.map(card)) : el("p", { class: "muted wk-empty" }, "No account matches."));
  }

  await load();
  return () => { disposed = true; reveals.dispose(); toast.hide(); };
}
