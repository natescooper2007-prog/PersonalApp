// Planned workouts in the Plan Workouts day panel: Mark done (or link a matching Oura
// workout), Edit, Move to another day, Delete (this one or the rest of its repeat), Undo done.
// Dates are "YYYY-MM-DD" strings from the server (the person's time zone).
import { el, formatLocalDate } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { durationLabel, distanceLabel } from "../workouts/format.js";

const STATE_LABELS = { planned: "Planned", done: "Done", missed: "Missed" };
const INTENSITY_LABELS = { easy: "Easy", moderate: "Moderate", hard: "Hard" };
const CATEGORY_ICONS = { run: "run", ride: "ride", swim: "swim", strength: "strength", stretch: "stretch", multisport: "multisport", other: "other" };

export function timeLabel(hhmm) {
  if (!hhmm) return "";
  const [hours, minutes] = hhmm.split(":").map(Number);
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" })
    .format(new Date(Date.UTC(2000, 0, 1, hours, minutes)));
}

export function createPlanned({ api, navigate }) {
  // One open action at a time: { id, kind: "move" | "delete" | "match", match? }.
  let open = null;
  let busy = false;

  async function act(helpers, work, { months } = {}) {
    if (busy) return;
    busy = true;
    try {
      const message = await work();
      open = null;
      await helpers.refresh(months);
      if (message) helpers.toast.show(message);
    } catch (error) {
      helpers.toast.show(error.message, "error");
      helpers.redraw();
    } finally {
      busy = false;
    }
  }

  async function markDone(plan, helpers) {
    try {
      const data = await api.get(`${helpers.apiBase}/planned/${plan.id}/done`);
      if (data.match) {
        open = { id: plan.id, kind: "match", match: data.match };
        helpers.redraw();
        return;
      }
    } catch (error) {
      helpers.toast.show(error.message, "error");
      return;
    }
    navigate(`${helpers.base}/log?plan=${plan.id}`);
  }

  function actions(plan, helpers) {
    const isOpen = open?.id === plan.id ? open : null;
    if (isOpen?.kind === "match") {
      const match = isOpen.match;
      const time = match.startTimeLocal ? timeLabel(match.startTimeLocal.slice(11, 16)) : "";
      return el("div", { class: "wk-plan-match", role: "group", "aria-label": "Oura match" },
        el("p", {}, el("strong", {}, "Matches your Oura workout. Link it?"), " ",
          [match.title, time, match.durationSeconds ? durationLabel(match.durationSeconds) : null, distanceLabel(match.distanceMeters)].filter(Boolean).join(" · ")),
        el("div", { class: "wk-entry-actions" },
          el("button", {
            type: "button",
            class: "button button-primary",
            onclick: () => act(helpers, async () => {
              await api.post(`${helpers.apiBase}/planned/${plan.id}/link`, { ouraId: match.id });
              return "Linked to your Oura workout.";
            })
          }, icon("link"), el("span", {}, "Link it")),
          el("button", {
            type: "button",
            class: "button button-secondary",
            onclick: () => navigate(`${helpers.base}/log?plan=${plan.id}`)
          }, "Log separately"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { open = null; helpers.redraw(); } }, "Cancel")));
    }
    if (isOpen?.kind === "move") {
      const date = el("input", { type: "date", class: "form-control", value: plan.date, "aria-label": `New day for ${plan.title}` });
      return el("form", {
        class: "wk-plan-move",
        onsubmit: (event) => {
          event.preventDefault();
          if (!date.value || date.value === plan.date) { open = null; helpers.redraw(); return; }
          act(helpers, async () => {
            await api.post(`${helpers.apiBase}/planned/${plan.id}/move`, { date: date.value });
            return `Moved to ${formatLocalDate(date.value, { weekday: "short", month: "short", day: "numeric" })}.`;
          }, { months: [date.value.slice(0, 7)] });
        }
      },
      el("label", { class: "wk-field-label" }, "Move to", date),
      plan.repeats ? el("p", { class: "wk-field-hint" }, "Only this one moves; the rest of the repeat stays.") : null,
      el("div", { class: "wk-entry-actions" },
        el("button", { type: "button", class: "button button-secondary", onclick: () => { open = null; helpers.redraw(); } }, "Cancel"),
        el("button", { type: "submit", class: "button button-primary" }, "Move")));
    }
    if (isOpen?.kind === "delete") {
      const remove = (scope) => act(helpers, async () => {
        const result = await api.delete(`${helpers.apiBase}/planned/${plan.id}${scope === "future" ? "?scope=future" : ""}`);
        return scope === "future" && result?.removed > 1 ? `Deleted ${result.removed} planned workouts.` : "Planned workout deleted.";
      });
      return el("div", { class: "wk-entry-actions wk-plan-confirm" },
        el("span", { class: "wk-confirm-text" }, plan.repeats ? "Delete which?" : "Delete this plan?"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { open = null; helpers.redraw(); } }, "Keep"),
        el("button", { type: "button", class: "button button-danger", onclick: () => remove("one") }, plan.repeats ? "This one" : "Delete"),
        plan.repeats && plan.state !== "done"
          ? el("button", { type: "button", class: "button button-danger", onclick: () => remove("future") }, "This and future")
          : null);
    }
    if (plan.state === "done") {
      return el("div", { class: "wk-entry-actions" },
        el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: () => act(helpers, async () => {
            await api.post(`${helpers.apiBase}/planned/${plan.id}/undo`, {});
            return plan.doneManualId ? "Not done. The logged workout is still in your history." : "Not done.";
          })
        }, "Undo done"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { open = { id: plan.id, kind: "delete" }; helpers.redraw(); } },
          icon("trash"), el("span", {}, "Delete")));
    }
    return el("div", { class: "wk-entry-actions wk-plan-actions-row" },
      el("button", { type: "button", class: "button button-primary", onclick: () => markDone(plan, helpers) }, icon("check"), el("span", {}, "Mark done")),
      el("a", { class: "button button-secondary", href: `${helpers.base}/plan/${plan.id}` }, icon("edit"), el("span", {}, "Edit")),
      el("button", { type: "button", class: "button button-secondary", onclick: () => { open = { id: plan.id, kind: "move" }; helpers.redraw(); } },
        icon("arrow"), el("span", {}, "Move to…")),
      el("button", { type: "button", class: "button button-secondary", onclick: () => { open = { id: plan.id, kind: "delete" }; helpers.redraw(); } },
        icon("trash"), el("span", {}, "Delete")));
  }

  function card(plan, helpers) {
    const stats = [
      timeLabel(plan.startTime),
      durationLabel(plan.durationSeconds),
      plan.targetDistanceMeters ? `Target ${distanceLabel(plan.targetDistanceMeters)}` : null,
      plan.intensity ? INTENSITY_LABELS[plan.intensity] : null
    ].filter(Boolean);
    return el("li", { class: `card wk-entry wk-plan is-${plan.state}` },
      el("span", { class: `wk-entry-icon wk-plan-icon cat-${plan.category}` }, icon(CATEGORY_ICONS[plan.category] || "other")),
      el("div", { class: "wk-entry-body" },
        el("div", { class: "wk-entry-top" },
          el("strong", { class: "wk-entry-title" }, plan.title),
          el("span", { class: `chip wk-plan-chip is-${plan.state}` }, STATE_LABELS[plan.state])
        ),
        el("p", { class: "wk-entry-stats" }, stats.join(" · ")),
        plan.repeats || plan.fromGoogle
          ? el("p", { class: "wk-entry-stats" }, [plan.repeats ? "Repeats weekly" : null, plan.fromGoogle ? "Updated from Google" : null].filter(Boolean).join(" · "))
          : null,
        plan.notes ? el("p", { class: "wk-entry-note" }, plan.notes) : null,
        actions(plan, helpers)));
  }

  return {
    reset() { open = null; },
    list(plans, helpers) {
      return el("ul", { class: "wk-entry-list wk-plan-list", "aria-label": "Planned" }, plans.map((plan) => card(plan, helpers)));
    }
  };
}
