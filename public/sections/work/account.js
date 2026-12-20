// Add or edit one account. /work/accounts/new?application=<id> links it to an
// application and suggests its company as the site. An existing password isn't
// loaded into the form: it's kept unless a new one is typed or Remove is ticked.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createToast, errorBox, field, loading, setChildren } from "./common.js";
import { copyText, createReveals, fetchPassword } from "./passwords.js";

const LIST = `${BASE}/accounts`;

export async function render(root, { api, setTitle, setBack, navigate }, [id]) {
  const isNew = id === "new";
  const params = new URL(window.location.href).searchParams;
  const fromApp = isNew ? params.get("application") : null;
  setBack(fromApp ? `${BASE}/applications/${fromApp}` : LIST, fromApp ? "Back to the application" : "Back to Accounts");
  setTitle(isNew ? "Add account" : "Account");
  const toast = createToast();
  const page = el("div", { class: "wk-page wk-account-page" }, loading());
  root.append(page, toast.node);
  const state = { list: null, account: null, busy: false, confirmDelete: false };
  let disposed = false;
  const reveals = createReveals(() => drawPassword());
  const passwordBox = el("div", { class: "wk-box" });
  const formBox = el("section", { class: "card" });
  const deleteBox = el("div", { class: "wk-box" });

  try {
    state.list = await api.get(`${API}/accounts`);
    if (!isNew) state.account = (await api.get(`${API}/accounts/${id}`)).account;
  } catch (error) {
    setChildren(page, errorBox(error));
    return () => toast.hide();
  }

  async function save(body) {
    if (state.busy) return;
    state.busy = true;
    try {
      if (isNew) {
        await api.post(`${API}/accounts`, body);
        navigate(fromApp ? `${BASE}/applications/${fromApp}` : LIST, { replace: true });
        return;
      }
      state.account = (await api.patch(`${API}/accounts/${id}`, body)).account;
      state.busy = false;
      toast.show("Saved.");
      draw();
    } catch (error) {
      state.busy = false;
      toast.show(error.message, { error: true });
    }
  }

  function form() {
    const account = state.account || {};
    const linkedApp = fromApp ? state.list.applications.find((app) => app.id === fromApp) : null;
    const input = (name, value, attrs = {}) => el("input", { class: "form-control", name, value: value || "", autocomplete: "off", ...attrs });
    const site = input("site", account.site || linkedApp?.company, { maxlength: "200", required: true, placeholder: "e.g. Maple Robotics careers" });
    const url = input("url", account.url, { type: "url", inputmode: "url", maxlength: "2000", placeholder: "https://…" });
    const username = input("username", account.username, { maxlength: "320", autocapitalize: "off", spellcheck: "false", placeholder: "Email or username" });
    const password = el("input", {
      class: "form-control wk-password-input", type: "password", name: "new-password", autocomplete: "new-password", maxlength: "500",
      autocapitalize: "off", spellcheck: "false", disabled: !state.list.passwords,
      placeholder: !state.list.passwords ? "Not available on this server" : account.hasPassword ? "Saved (type to change it)" : "Password"
    });
    const toggle = el("button", { type: "button", class: "wk-icon-button", "aria-label": "Show what's typed", disabled: !state.list.passwords }, icon("eye"));
    toggle.addEventListener("click", () => {
      const show = password.type === "password";
      password.type = show ? "text" : "password";
      toggle.setAttribute("aria-label", show ? "Hide what's typed" : "Show what's typed");
      toggle.replaceChildren(icon(show ? "eyeOff" : "eye"));
    });
    const generate = el("button", { type: "button", class: "button button-secondary", disabled: !state.list.passwords }, icon("sparkle"), "Generate");
    generate.addEventListener("click", async () => {
      try {
        password.value = (await api.post(`${API}/accounts/generate-password`)).password;
        password.type = "text";
        toggle.replaceChildren(icon("eyeOff"));
        toast.show("A strong password is filled in. Use it on the site, then save.");
      } catch (error) {
        toast.show(error.message, { error: true });
      }
    });
    const remove = account.hasPassword ? el("input", { type: "checkbox", class: "wk-check" }) : null;
    remove?.addEventListener("change", () => { password.disabled = remove.checked; if (remove.checked) password.value = ""; });
    const application = el("select", { class: "form-control", name: "applicationId" },
      el("option", { value: "" }, "None"),
      state.list.applications.map((app) => el("option", { value: app.id, selected: app.id === (account.application?.id || fromApp) }, `${app.role} at ${app.company}`)));
    const notes = el("textarea", { class: "form-control wk-textarea", name: "notes", rows: "3", maxlength: "4000", placeholder: "e.g. security question hint, which email it uses" });
    notes.value = account.notes || "";
    const node = el("form", { class: "wk-form", autocomplete: "off" },
      field("Site", site),
      field("Link", url),
      field("Username or email", username),
      el("div", { class: "wk-field" },
        el("label", { class: "wk-label", for: "wk-account-password" }, "Password"),
        el("div", { class: "wk-password-row" }, password, toggle, generate),
        el("p", { class: "muted wk-hint" }, "Stored encrypted. It never goes into the sheet.")),
      remove ? el("label", { class: "wk-check-label" }, remove, el("span", {}, "Remove the saved password")) : null,
      field("Application", application),
      field("Notes", notes),
      el("div", { class: "wk-row-buttons" },
        el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, isNew ? "Save account" : "Save"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => navigate(fromApp ? `${BASE}/applications/${fromApp}` : LIST) }, "Cancel")));
    password.id = "wk-account-password";
    node.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!site.value.trim()) { site.focus(); return; }
      const body = { site: site.value, url: url.value.trim() || null, username: username.value, notes: notes.value, applicationId: application.value || null };
      if (remove?.checked) body.password = null;
      else if (password.value) body.password = password.value;
      save(body);
    });
    return node;
  }

  function savedPassword() {
    const account = state.account;
    if (!account?.hasPassword) return null;
    const shown = reveals.get(account.id);
    const reveal = async (copy) => {
      try {
        const value = await fetchPassword(api, account.id);
        if (copy) {
          await copyText(value, { clearAfter: true });
          toast.show("Password copied. It's cleared from the clipboard in 30 seconds.");
        } else reveals.show(account.id, value);
      } catch (error) {
        toast.show(error.message, { error: true });
      }
    };
    return el("section", { class: "card wk-form" },
      el("h2", { class: "wk-card-title" }, "Saved password"),
      el("div", { class: "wk-secret-row" },
        el("span", { class: `wk-secret-value${shown ? " is-shown" : ""}` }, shown ?? "••••••••••"),
        el("button", {
          type: "button", class: "wk-icon-button", "aria-label": shown ? "Hide the password" : "Show the password",
          onclick: () => (shown ? reveals.hide(account.id) : reveal(false))
        }, icon(shown ? "eyeOff" : "eye")),
        el("button", { type: "button", class: "wk-icon-button", "aria-label": "Copy the password", onclick: () => reveal(true) }, icon("copy"))),
      el("p", { class: "muted wk-hint" }, "Shown for 30 seconds."));
  }

  function deleteCard() {
    if (isNew) return null;
    if (!state.confirmDelete) {
      return el("button", { type: "button", class: "button button-secondary wk-danger-text wk-delete", onclick: () => { state.confirmDelete = true; drawDelete(); } }, icon("trash"), "Delete account");
    }
    return el("section", { class: "card wk-form" },
      el("p", {}, `Delete the ${state.account.site} login from the app? The password can't be recovered. Its row in the sheet stays, marked “Deleted in app”.`),
      el("div", { class: "wk-row-buttons" },
        el("button", {
          type: "button", class: "button button-danger",
          onclick: async () => {
            try {
              await api.delete(`${API}/accounts/${id}`);
              navigate(LIST, { replace: true });
            } catch (error) {
              toast.show(error.message, { error: true });
            }
          }
        }, icon("trash"), "Delete"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirmDelete = false; drawDelete(); } }, "Cancel")));
  }

  const drawPassword = () => { if (!disposed) setChildren(passwordBox, savedPassword()); };
  const drawDelete = () => { if (!disposed) setChildren(deleteBox, deleteCard()); };
  // After a save: everything, with the form rebuilt from the saved account.
  function draw() {
    if (disposed) return;
    if (state.account) setTitle(state.account.site);
    setChildren(formBox, form());
    drawPassword();
    drawDelete();
    setChildren(page,
      !state.list.passwords ? el("p", { class: "card wk-hint wk-warn" }, "Passwords can't be saved: TOKEN_ENCRYPTION_KEY isn't set on the server.") : null,
      passwordBox, formBox, deleteBox);
  }

  draw();
  return () => { disposed = true; reveals.dispose(); toast.hide(); };
}
