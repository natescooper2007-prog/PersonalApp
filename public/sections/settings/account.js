// Settings → Account: password, time zone, log out everywhere, download your data,
// and delete your account (everything in it, at once).
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { timeZoneOptions } from "../../js/time-zones.js";
import { field, input, statusLine } from "./common.js";

export async function renderAccount(root, { api, session, setTitle, setBack }) {
  setTitle("Account");
  setBack("/settings", "Back to Settings");

  // ---- Password ----
  const current = input({ type: "password", autocomplete: "current-password" });
  const next = input({ type: "password", autocomplete: "new-password", minlength: "10", maxlength: "128" });
  const repeat = input({ type: "password", autocomplete: "new-password" });
  const passwordStatus = statusLine();
  const passwordForm = el("form", { class: "card st-form", novalidate: true },
    el("h2", { class: "st-card-title" }, "Change password"),
    field("Current password", current),
    field("New password", next, "At least 10 characters. Your other devices are logged out; this one stays logged in."),
    field("Repeat new password", repeat),
    passwordStatus.node,
    el("button", { type: "submit", class: "button button-primary" }, "Change password"));
  passwordForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (next.value !== repeat.value) return passwordStatus.show("The new passwords don't match.", { error: true });
    const button = passwordForm.querySelector("button");
    button.disabled = true;
    try {
      await api.post("/api/settings/account/password", { current: current.value, next: next.value });
      passwordForm.reset();
      passwordStatus.show("Password changed. Other devices were logged out.");
    } catch (error) {
      passwordStatus.show(error.message, { error: true });
    } finally {
      button.disabled = false;
    }
    return undefined;
  });

  // ---- Time zone ----
  const zone = el("select", { class: "form-control" }, timeZoneOptions(session.user.timeZone));
  const zoneStatus = statusLine();
  const zoneForm = el("form", { class: "card st-form" },
    el("h2", { class: "st-card-title" }, "Time zone"),
    field("Your time zone", zone, "“Today”, midnight resets and reminders follow this time zone."),
    zoneStatus.node,
    el("button", { type: "submit", class: "button button-secondary" }, "Save time zone"));
  zoneForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api.put("/api/settings/account/time-zone", { timeZone: zone.value });
      session.user.timeZone = zone.value;
      zoneStatus.show(`Saved: ${zone.value.replace(/_/g, " ")}.`);
    } catch (error) {
      zoneStatus.show(error.message, { error: true });
    }
  });

  // ---- Log out everywhere ----
  const everywhereStatus = statusLine();
  let everywhereArmed = false;
  const everywhere = el("button", { type: "button", class: "button button-secondary" }, icon("logout"), el("span", {}, "Log out of all devices"));
  everywhere.addEventListener("click", async () => {
    if (!everywhereArmed) {
      everywhereArmed = true;
      everywhere.lastChild.textContent = "Tap again to log out everywhere";
      return;
    }
    try {
      await api.post("/api/settings/account/logout-everywhere");
      location.replace("/login");
    } catch (error) {
      everywhereStatus.show(error.message, { error: true });
    }
  });

  // ---- Delete ----
  const deletePassword = input({ type: "password", autocomplete: "current-password" });
  const deleteWord = input({ type: "text", autocapitalize: "none", placeholder: "delete" });
  const deleteStatus = statusLine();
  const deleteForm = el("form", { class: "card st-form st-danger-card", novalidate: true },
    el("h2", { class: "st-card-title" }, "Delete my account"),
    el("p", { class: "st-hint" }, "Deletes your account and all of its data at once: to-dos, reminders, school, workouts, cooking, triathlon, DragonVale, Work and your connections. This can't be undone. Download your data first if you want a copy."),
    field("Your password", deletePassword),
    field("Type delete to confirm", deleteWord),
    deleteStatus.node,
    el("button", { type: "submit", class: "button button-danger" }, icon("trash"), el("span", {}, "Delete my account and all data")));
  deleteForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (deleteWord.value.trim().toLowerCase() !== "delete") return deleteStatus.show("Type delete to confirm.", { error: true });
    const button = deleteForm.querySelector("button");
    button.disabled = true;
    try {
      await api.post("/api/settings/account/delete", { password: deletePassword.value });
      location.replace("/login");
    } catch (error) {
      deleteStatus.show(error.message, { error: true });
      button.disabled = false;
    }
    return undefined;
  });

  root.append(
    passwordForm,
    zoneForm,
    el("section", { class: "card st-form" },
      el("h2", { class: "st-card-title" }, "Your data"),
      el("p", { class: "st-hint" }, "Everything you've added and synced, as one JSON file. Passwords and keys aren't included, and resume PDFs are listed by name only."),
      el("a", { class: "button button-secondary", href: "/api/settings/account/export", download: "" }, icon("download"), el("span", {}, "Download my data")),
      el("p", { class: "muted st-hint" }, el("a", { href: "/privacy" }, "What's stored and how it's used"))),
    el("section", { class: "card st-form" },
      el("h2", { class: "st-card-title" }, "Devices"),
      el("p", { class: "st-hint" }, "Ends every session, including this one. You'll log in again."),
      everywhereStatus.node,
      everywhere),
    deleteForm
  );
}
