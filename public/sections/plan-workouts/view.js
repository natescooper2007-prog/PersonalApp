// Plan Workouts: the Workouts page (public/sections/workouts/view.js) laid out calendar first,
// without quick logs, with Oura instead of Garmin and planned workouts synced with a
// "Workouts" calendar in Google. Manual workouts are the same rows as in Workouts.
// Sub-pages: /plan-workouts/log, /plan-workouts/log/<id>, /plan-workouts/log?plan=<id>
// (Mark done), /plan-workouts/plan?date=… and /plan-workouts/plan/<id> (plan-view.js).
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { renderWorkoutsPage } from "../workouts/view.js";
import { createPlanned } from "./planned.js";

const SINCE_TILES = [
  ["run", "Runs", "run"],
  ["ride", "Rides", "ride"],
  ["swim", "Swims", "swim"],
  ["strength", "Strength", "strength"],
  ["stretch", "Stretch", "stretch"],
  ["other", "Other", "other"]
];

const ouraSync = {
  key: "oura",
  title: "Oura",
  path: "/api/plan-workouts/oura/sync",
  notConnected: (status) => status?.reconnect
    ? el("span", { class: "muted" }, "Oura needs you to sign in again.")
    : status?.configured === false
      ? el("span", { class: "muted" }, "Oura isn't set up on the server yet.")
      : el("span", { class: "muted" }, "Not connected. ",
        el("a", { href: "/settings/connections#oura" }, "Connect Oura in Settings"), "."),
  reconnect: () => el("a", { class: "button button-primary", href: "/api/plan-workouts/oura/connect" },
    icon("sync"), el("span", {}, "Reconnect Oura")),
  // Activity names no rule matched yet: shown so nothing is silently miscounted.
  extra: (status) => status?.unmapped?.length
    ? el("p", { class: "muted wk-sync-note" }, `Counted as Other: ${status.unmapped.join(", ")}.`)
    : null,
  done: (result) => `Oura synced: ${result.added} new ${result.added === 1 ? "workout" : "workouts"}.`
};

// The Workouts calendar in Google: status, Reconnect when the app-calendar permission is
// missing, "Create it again" when it was deleted, and the ✓ setting.
function googleSync(api) {
  return {
    key: "google",
    title: "Google Calendar",
    path: "/api/plan-workouts/planned/sync",
    needsReconnect: (status) => status?.connected && !status.canWrite,
    notConnected: (status) => !status?.configured
      ? el("span", { class: "muted" }, "Google Calendar isn't set up on the server.")
      : status.connected
        ? el("span", { class: "muted" }, "Reconnect Google to put planned workouts in your calendar.")
        : el("span", { class: "muted" }, "Not connected. Connect Google to put planned workouts in a Workouts calendar."),
    reconnect: () => el("a", { class: "button button-primary", href: "/api/school/google/connect?return=plan-workouts" },
      icon("sync"), el("span", {}, "Reconnect Google")),
    errorAction: (status, helpers) => status.error === "calendar_gone"
      ? el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: async (event) => {
            event.currentTarget.disabled = true;
            try {
              await api.post("/api/plan-workouts/planned/google/recreate", {});
              await api.post("/api/plan-workouts/planned/sync", {}, { timeoutMs: 120_000 }).catch(() => {});
              await helpers.refresh();
              helpers.toast.show("Made a new Workouts calendar.");
            } catch (error) {
              helpers.toast.show(error.message, "error");
            }
          }
        }, "Create it again")
      : null,
    extra: (status) => status?.skippedAllDay
      ? el("p", { class: "muted wk-sync-note" },
          `Ignored ${status.skippedAllDay} all-day ${status.skippedAllDay === 1 ? "event" : "events"} in the Workouts calendar (only timed events become plans).`)
      : null,
    after: (status, helpers) => {
      if (!status?.connected) {
        return status?.configured
          ? el("a", { class: "button button-secondary wk-google-connect", href: "/api/school/google/connect?return=plan-workouts" },
              el("span", {}, "Connect Google"))
          : null;
      }
      const box = el("input", { type: "checkbox", checked: status.markDone !== false });
      box.addEventListener("change", async () => {
        box.disabled = true;
        try {
          await api.put("/api/plan-workouts/planned/settings", { markDone: box.checked });
          helpers.toast.show(box.checked ? "Done workouts get a ✓ in Google." : "Done workouts keep their title in Google.");
        } catch (error) {
          box.checked = !box.checked;
          helpers.toast.show(error.message, "error");
        } finally {
          box.disabled = false;
        }
      });
      return el("label", { class: "wk-plan-check wk-mark-done" }, box, el("span", {}, "Mark done workouts with ✓ in Google"));
    },
    done: (result) => {
      const pulled = result.result?.pulled;
      const changes = pulled ? pulled.added + pulled.updated + pulled.removed : 0;
      return changes ? `Google synced: ${changes} ${changes === 1 ? "change" : "changes"} from your calendar.` : "Google synced.";
    }
  };
}

export function render(root, ctx) {
  const has = ctx.has || (() => true);
  const planned = createPlanned({ api: ctx.api, navigate: ctx.navigate });
  return renderWorkoutsPage(root, ctx, {
    base: "/plan-workouts",
    apiBase: "/api/plan-workouts",
    layout: "plan",
    quickLog: false,
    sinceTiles: SINCE_TILES,
    manualOn: true,
    planned,
    syncs: [has("plan-workouts.oura") ? ouraSync : null, googleSync(ctx.api)].filter(Boolean),
    subpage: (subpath) => {
      const match = /^\/plan(?:\/([1-9]\d{0,17}))?\/?$/.exec(subpath);
      if (!match) return null;
      return async (pageRoot, pageCtx) => {
        const { renderPlanPage } = await import("./plan-view.js");
        return renderPlanPage(pageRoot, pageCtx, match[1] || null, { base: "/plan-workouts", apiBase: "/api/plan-workouts" });
      };
    }
  });
}
