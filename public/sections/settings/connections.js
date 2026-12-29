// Settings → Connections: your own Brightspace feed, Google Calendar, Gmail deadlines,
// Garmin key, recipe site, Google Sheets and portfolio. Keys are encrypted on the server
// and never come back: a saved key shows as "saved, ends in …". Only connections for
// sections you have turned on are listed.
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { field, input, setChildren, statusLine, when } from "./common.js";

const API = "/api/settings/connections";

// One card per connection: fields (secret ones are never shown back), instructions.
const CARDS = [
  {
    kind: "brightspace",
    title: "Brightspace calendar",
    intro: "Your course deadlines from Brightspace, synced every hour.",
    steps: ["In Brightspace, open Calendar, then Subscribe.", "Copy the feed address (it starts with https://) and paste it here."],
    fields: [{ name: "feedUrl", label: "Calendar feed address", secret: true, type: "url" }],
    check: "Sync now"
  },
  { kind: "google_calendar" },
  { kind: "email_intake" },
  {
    kind: "garmin",
    title: "Garmin",
    intro: "Your runs, rides and swims from Garmin Connect, synced every hour.",
    steps: ["On Garmin Connect, open Settings, then Personal API Token, and create a key.", "Paste the key here."],
    fields: [{ name: "apiKey", label: "Garmin key", secret: true }],
    check: "Sync now"
  },
  { kind: "oura" },
  {
    kind: "recipe_site",
    title: "Recipe site",
    intro: "Your grocery list and recipes from your recipe site.",
    steps: ["On the recipe site, open API keys and create a read-and-write key.", "Paste the site's address and the key here."],
    fields: [
      { name: "url", label: "Site address", type: "url", placeholder: "https://…" },
      { name: "apiKey", label: "API key", secret: true }
    ],
    check: "Check"
  },
  {
    kind: "work_sheet",
    title: "Work Google Sheet",
    intro: "Your networking contacts and applications, synced both ways with your own sheet.",
    sheet: true,
    fields: [
      { name: "sheetId", label: "Sheet link", placeholder: "https://docs.google.com/spreadsheets/d/…" },
      { name: "contacts", label: "Contacts tab", tab: true, placeholder: "Networking contacts" },
      { name: "companies", label: "Companies tab", tab: true, placeholder: "Toronto + GTA tech" },
      { name: "applications", label: "Applications tab", tab: true, placeholder: "Applications" },
      { name: "accounts", label: "Accounts tab", tab: true, placeholder: "Accounts" }
    ],
    check: "Check"
  },
  {
    kind: "portfolio",
    title: "Portfolio site",
    intro: "Where resumes get your experience, projects and skills. Until you add it, resumes use a made-up sample.",
    steps: ["Paste your portfolio site's address and its API key (the site serves /api/resume)."],
    fields: [
      { name: "url", label: "Site address", type: "url", placeholder: "https://…" },
      { name: "apiKey", label: "API key", secret: true }
    ],
    check: "Check"
  },
  {
    kind: "dragonvale_sheet",
    title: "DragonVale checklist sheet",
    intro: "Ticks column A of your checklist sheet for the dragons you own. Nothing else in the sheet is changed.",
    sheet: true,
    fields: [{ name: "sheetId", label: "Sheet link", placeholder: "https://docs.google.com/spreadsheets/d/…" }],
    check: "Check"
  },
  {
    kind: "budget_sheet",
    title: "Budget Google Sheet",
    intro: "Your budget in your own sheet: a Transactions tab you can edit (categories come back to the app) and a tab per month. Months before the first month stay in the app only.",
    sheet: true,
    fields: [
      { name: "sheetId", label: "Sheet link", placeholder: "https://docs.google.com/spreadsheets/d/…" },
      { name: "startMonth", label: "First month in the sheet (YYYY-MM)", placeholder: "2026-08" }
    ],
    check: "Check"
  }
];

function statusText(status) {
  if (!status?.saved) return el("p", { class: "muted st-hint" }, "Not connected.");
  return el("div", { class: "st-conn-status" },
    el("p", { class: "st-hint" }, icon("check"), status.hint ? `Saved, key ends in …${status.hint}.` : "Saved."),
    status.lastError
      ? el("p", { class: "st-hint st-warn" }, `Last try failed ${when(status.lastAttemptAt)}: ${status.lastError}`)
      : status.lastOkAt ? el("p", { class: "muted st-hint" }, `Last worked ${when(status.lastOkAt)}.`) : null);
}

export async function renderConnections(root, { api, setTitle, setBack }) {
  setTitle("Connections");
  setBack("/settings", "Back to Settings");
  const list = el("div", { class: "st-conn-list" });
  const pageStatus = statusLine();
  root.append(
    el("p", { class: "muted st-intro" }, "Each connection is yours alone. Keys are encrypted and never shown again after you save them."),
    pageStatus.node,
    list);

  let data;
  try {
    data = await api.get(API);
  } catch (error) {
    pageStatus.show(error.message, { error: true });
    return;
  }
  // A one-time Gmail token, shown until the page is left.
  let freshToken = null;

  function shareNote() {
    return data.serviceAccountEmail
      ? el("div", { class: "st-share" },
        el("p", { class: "st-hint" }, "In Google Sheets, tap Share and add this address as an Editor:"),
        el("code", { class: "st-code" }, data.serviceAccountEmail),
        copyButton(data.serviceAccountEmail, "Copy address"))
      : el("p", { class: "st-hint st-warn" }, "The server has no Google service account (GOOGLE_SERVICE_ACCOUNT_JSON_BASE64), so sheets can't be used yet.");
  }

  function copyButton(text, label) {
    const button = el("button", { type: "button", class: "button button-secondary st-copy" }, icon("copy"), el("span", {}, label));
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        button.lastChild.textContent = "Copied";
      } catch {
        button.lastChild.textContent = "Select and copy it";
      }
    });
    return button;
  }

  function formCard(card) {
    const status = data.connections[card.kind];
    const line = statusLine();
    const saved = status?.saved;
    const inputs = card.fields.map((spec) => {
      const value = spec.secret ? "" : spec.tab ? status?.config?.tabs?.[spec.name] || "" : spec.name === "sheetId" ? status?.config?.sheetId || "" : status?.config?.[spec.name] || "";
      return {
        spec,
        node: input({
          type: spec.secret ? "password" : spec.type || "text",
          value,
          placeholder: spec.secret && saved ? "Saved. Leave empty to keep it." : spec.placeholder || "",
          inputmode: spec.type === "url" ? "url" : null,
          autocapitalize: "none"
        })
      };
    });
    const tabInputs = inputs.filter(({ spec }) => spec.tab);
    const mainInputs = inputs.filter(({ spec }) => !spec.tab);
    const busy = (on) => { for (const button of form.querySelectorAll("button")) button.disabled = on; };

    async function run(request, success) {
      busy(true);
      line.show("Working…");
      try {
        const result = await request();
        data = result;
        draw();
        return result;
      } catch (error) {
        line.show(error.message, { error: true });
        busy(false);
        return null;
      } finally {
        if (success && !line.node.classList.contains("is-error")) line.show(typeof success === "function" ? success() : success);
      }
    }

    const form = el("form", { class: "card st-form st-conn", novalidate: true },
      el("h2", { class: "st-card-title" }, card.title),
      el("p", { class: "st-hint" }, card.intro),
      statusText(status),
      card.steps ? el("ol", { class: "st-steps" }, card.steps.map((step) => el("li", {}, step))) : null,
      card.sheet ? shareNote() : null,
      mainInputs.map(({ spec, node }) => field(spec.label, node)),
      tabInputs.length
        ? el("details", { class: "st-tabs" },
          el("summary", {}, "Tab names (optional)"),
          el("p", { class: "muted st-hint" }, "Leave empty for the usual names."),
          tabInputs.map(({ spec, node }) => field(spec.label, node)))
        : null,
      line.node,
      el("div", { class: "st-actions" },
        el("button", { type: "submit", class: "button button-primary" }, saved ? "Save changes" : "Save"),
        saved && card.check ? el("button", { type: "button", class: "button button-secondary", "data-check": "" }, icon("sync"), el("span", {}, card.check)) : null,
        saved ? el("button", { type: "button", class: "button button-secondary st-remove", "data-remove": "" }, "Remove") : null));

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const body = {};
      for (const { spec, node } of mainInputs) if (!(spec.secret && saved && !node.value.trim())) body[spec.name] = node.value.trim();
      if (tabInputs.length) body.tabs = Object.fromEntries(tabInputs.map(({ spec, node }) => [spec.name, node.value.trim()]));
      await run(() => api.put(`${API}/${card.kind}`, body));
      if (!line.node.classList.contains("is-error")) flash(card.kind, "Saved.");
    });
    form.querySelector("[data-check]")?.addEventListener("click", async () => {
      busy(true);
      line.show("Checking…");
      try {
        const result = await api.post(`${API}/${card.kind}/check`, {}, { timeoutMs: 120_000 });
        data = result;
        draw();
        flash(card.kind, result.message, !result.ok);
      } catch (error) {
        line.show(error.message, { error: true });
        busy(false);
      }
    });
    let removeArmed = false;
    form.querySelector("[data-remove]")?.addEventListener("click", async (event) => {
      if (!removeArmed) {
        removeArmed = true;
        event.currentTarget.textContent = "Tap again to remove";
        return;
      }
      await run(() => api.delete(`${API}/${card.kind}`));
    });
    form.dataset.kind = card.kind;
    return form;
  }

  // After a redraw: a message on one card.
  function flash(kind, message, error = false) {
    const card = list.querySelector(`[data-kind="${kind}"] .st-status`);
    if (!card) return;
    card.textContent = message;
    card.classList.toggle("is-error", error);
    card.hidden = false;
  }

  // What Google is used for, by the features that are on.
  function calendarUses(status) {
    const uses = [];
    if (status?.school !== false) {
      uses.push(el("p", { class: "st-hint" }, "Shows your classes in School and fills in course names. School only reads your calendar."));
    }
    if (status?.mealPlan) {
      uses.push(el("p", { class: "st-hint" },
        "Meal plan puts your meals in a separate \"Meals\" calendar the Hub creates, and can show when you're busy. It never changes your other calendars."));
    }
    if (status?.workoutPlan) {
      uses.push(el("p", { class: "st-hint" },
        "Plan Workouts puts planned workouts in a separate \"Workouts\" calendar the Hub creates. It never changes your other calendars."));
    }
    return uses;
  }

  function calendarCard() {
    const status = data.connections.google_calendar;
    const form = el("section", { class: "card st-form st-conn", "data-kind": "google_calendar" },
      el("h2", { class: "st-card-title" }, "Google Calendar"),
      ...calendarUses(status),
      el("p", { class: "st-status", hidden: true }));
    if (!status?.configured) {
      form.append(el("p", { class: "st-hint st-warn" }, "Google Calendar isn't set up on the server (Google OAuth environment variables)."));
      return form;
    }
    if (status.connected) {
      const needsMeals = (status.mealPlan || status.workoutPlan) && status.canWriteMeals === false;
      form.append(...[
        el("p", { class: "st-hint" }, icon("check"), "Connected."),
        needsMeals && el("p", { class: "st-hint st-warn" },
          status.mealPlan ? "Reconnect Google to allow meal planning." : "Reconnect Google to put planned workouts in your calendar."),
        needsMeals && el("a", { class: "button button-primary", href: "/api/school/google/connect?return=settings" }, "Reconnect Google"),
        el("div", { class: "st-actions" }, el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: async () => {
            try {
              await api.delete("/api/school/google");
              data = await api.get(API);
              draw();
            } catch (error) {
              flash("google_calendar", error.message, true);
            }
          }
        }, "Disconnect"))
      ].filter(Boolean));
      return form;
    }
    form.append(
      el("div", { class: "st-note" },
        icon("info"),
        el("p", {}, "Google will say it hasn't verified this app. That's expected for a small private app: tap ",
          el("strong", {}, "Advanced"), ", then ", el("strong", {}, "Go to … (unsafe)"),
          status.mealPlan || status.workoutPlan
            ? ", and allow the calendar access it asks for. You can disconnect any time."
            : ", and allow read-only calendar access. You can disconnect any time.")),
      el("a", { class: "button button-primary", href: "/api/school/google/connect?return=settings" }, "Connect Google Calendar"));
    return form;
  }

  function intakeCard() {
    const status = data.connections.email_intake;
    const line = statusLine();
    const form = el("section", { class: "card st-form st-conn", "data-kind": "email_intake" },
      el("h2", { class: "st-card-title" }, "Gmail deadlines"),
      el("p", { class: "st-hint" }, "A Google Apps Script in your Gmail sends school emails here; Claude finds the deadlines and you approve them in School. Only the sender, subject and the deadlines found are kept."),
      statusText(status),
      el("ol", { class: "st-steps" },
        el("li", {}, "Make a token below (it's shown once)."),
        el("li", {}, "In Google Apps Script, paste the Hub's Gmail script (scripts/gmail-deadlines.gs)."),
        el("li", {}, "In its Script Properties, set WEBHOOK_URL and WEBHOOK_SECRET to the values below.")),
      el("div", { class: "st-share" },
        el("p", { class: "st-hint" }, "WEBHOOK_URL"),
        el("code", { class: "st-code" }, data.webhookUrl),
        copyButton(data.webhookUrl, "Copy address")),
      freshToken
        ? el("div", { class: "st-share" },
          el("p", { class: "st-hint" }, "WEBHOOK_SECRET (shown once; copy it now)"),
          el("code", { class: "st-code" }, freshToken),
          copyButton(freshToken, "Copy token"))
        : null,
      line.node,
      el("div", { class: "st-actions" },
        el("button", {
          type: "button",
          class: "button button-primary",
          onclick: async () => {
            try {
              const result = await api.post(`${API}/email_intake/token`);
              freshToken = result.token;
              data = result;
              draw();
            } catch (error) {
              line.show(error.message, { error: true });
            }
          }
        }, status?.saved ? "Make a new token" : "Make a token"),
        status?.saved ? el("button", {
          type: "button",
          class: "button button-secondary st-remove",
          onclick: async () => {
            try {
              data = await api.delete(`${API}/email_intake`);
              freshToken = null;
              draw();
            } catch (error) {
              line.show(error.message, { error: true });
            }
          }
        }, "Turn off") : null),
      status?.saved ? el("p", { class: "muted st-hint" }, "A new token stops the old one working.") : null);
    return form;
  }

  // Oura: an OAuth sign-in (like Google Calendar). Only the workout scope is asked for.
  const OURA_RESULTS = {
    connected: ["Oura connected. Your workouts are syncing now.", false],
    denied: ["Oura access wasn't allowed. Connect again and allow access to workouts.", true],
    failed: ["Oura sign-in didn't finish. Try again in a moment.", true],
    state: ["That Oura sign-in expired. Start again from here.", true]
  };
  const ouraResult = OURA_RESULTS[new URLSearchParams(location.search).get("oura")] || null;
  if (ouraResult) history.replaceState(null, "", `${location.pathname}${location.hash}`);

  function ouraCard() {
    const status = data.connections.oura;
    const form = el("section", { class: "card st-form st-conn", "data-kind": "oura" },
      el("h2", { class: "st-card-title" }, "Oura"),
      el("p", { class: "st-hint" }, "Your Oura workouts in Plan Workouts, synced every hour. The Hub only asks for workouts, and Oura data is never sent to Claude."),
      el("p", { class: `st-status${ouraResult?.[1] ? " is-error" : ""}`, hidden: !ouraResult }, ouraResult?.[0] || ""));
    if (!status?.configured) {
      form.append(el("p", { class: "st-hint st-warn" }, "Oura isn't set up on the server (OURA_CLIENT_ID, OURA_CLIENT_SECRET and OURA_REDIRECT_URI)."));
      return form;
    }
    const connect = (label) => el("a", { class: "button button-primary", href: "/api/plan-workouts/oura/connect" }, label);
    if (!status.connected) {
      form.append(connect("Connect Oura"));
      return form;
    }
    const synced = status.lastSyncedAt
      ? `Last sync ${new Date(status.lastSyncedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.`
      : "Not synced yet.";
    form.append(...[
      status.reconnect
        ? el("p", { class: "st-hint st-warn", role: "alert" }, status.message)
        : el("p", { class: "st-hint" }, icon("check"), `Connected. ${synced}`),
      !status.reconnect && status.error ? el("p", { class: "st-hint st-warn", role: "alert" }, status.message) : null,
      el("div", { class: "st-actions" },
        status.reconnect ? connect("Reconnect Oura") : null,
        el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: async () => {
            try {
              await api.delete("/api/plan-workouts/oura");
              data = await api.get(API);
              draw();
            } catch (error) {
              flash("oura", error.message, true);
            }
          }
        }, "Disconnect")),
      el("p", { class: "muted st-hint" }, "Disconnecting keeps the workouts already brought in.")
    ].filter(Boolean));
    return form;
  }

  function draw() {
    const cards = CARDS.filter((card) => card.kind in data.connections).map((card) => {
      if (card.kind === "google_calendar") return calendarCard();
      if (card.kind === "oura") return ouraCard();
      if (card.kind === "email_intake") return intakeCard();
      return formCard(card);
    });
    setChildren(list, cards.length ? cards : el("p", { class: "muted card" }, "None of your features use a connection."));
  }
  draw();
  // From Home's Get started: /settings/connections#garmin opens that card's steps.
  const target = decodeURIComponent(location.hash.slice(1));
  const card = target && list.querySelector(`[data-kind="${CSS.escape(target)}"]`);
  if (card) {
    card.classList.add("is-target");
    card.scrollIntoView({ block: "start" });
    card.querySelector("input, button")?.focus({ preventScroll: true });
  }
}
