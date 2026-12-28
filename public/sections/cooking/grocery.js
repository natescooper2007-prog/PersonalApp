// Grocery list: the recipe website's list, shown as a note that sorts itself.
// Type or paste items (one per line), tick them off, tap an item to edit its
// text, and use "…" to move it to another category (remembered) or delete it.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { copyButton, manualCopyPanel } from "./copy.js";
import { groceryText } from "./text-format.js";
import { createSometimes } from "./sometimes.js";
import { createMealPlan } from "./meal-plan.js";

function setChildren(node, ...children) {
  node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
}

function lineText(item) {
  return item.amount ? `${item.amount} ${item.name}` : item.name;
}

export function renderGrocery(root, { api, has = () => true }) {
  // The grocery list and the Sometimes / Costco lists are separate features.
  const groceryOn = has("cooking.grocery");
  const keptOn = has("cooking.sometimes");
  const mealPlanOn = has("cooking.mealplan");
  const state = {
    data: null,
    loadError: null,
    message: null,
    busy: false,
    editingId: null,
    menuId: null,
    manualCopy: null
  };
  let disposed = false;

  const status = el("p", { class: "ck-status", role: "status" });
  const body = el("div", { class: "ck-grocery-body" });
  // Sometimes need sits under the grocery list and loads on its own, so it
  // still works when the recipe site is down.
  // Costco works the same way and sits under Sometimes need.
  const keptListOptions = {
    api,
    getGroceryKeys: () => state.data
      ? new Set(state.data.categories.flatMap((category) => category.items.filter((item) => !item.checked).map((item) => item.key)))
      : null,
    onGroceryChange: (data) => {
      if (data?.categories) {
        state.data = data;
        draw();
      }
    }
  };
  const sometimes = createSometimes({ ...keptListOptions, list: "sometimes" });
  const costco = createSometimes({ ...keptListOptions, list: "costco" });
  // The week's meal plan sits on top; adding its ingredients refreshes the list below.
  const mealPlan = mealPlanOn
    ? createMealPlan({ api, onGroceriesAdded: () => { if (groceryOn) load({ quiet: true }).then(draw); } })
    : null;
  root.replaceChildren(el("div", { class: "ck-grocery-page" },
    mealPlan ? mealPlan.node : null,
    groceryOn ? body : null, keptOn ? sometimes.node : null, keptOn ? costco.node : null));

  function say(text, type = "info") {
    state.message = text ? { text, type } : null;
    status.textContent = text || "";
    status.className = `ck-status${type === "error" ? " is-error" : ""}`;
  }

  async function run(action, { success } = {}) {
    if (state.busy) return;
    state.busy = true;
    say("");
    draw();
    try {
      const result = await action();
      if (result?.categories) state.data = result;
      if (success) say(typeof success === "function" ? success(result) : success);
    } catch (error) {
      say(error.message, "error");
      if (error.status === 404) await load({ quiet: true });
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  async function load({ quiet = false } = {}) {
    try {
      state.data = await api.get("/api/cooking/grocery");
      state.loadError = null;
    } catch (error) {
      if (!quiet || !state.data) state.loadError = error;
      else say(error.message, "error");
    }
  }

  function findItem(id) {
    for (const category of state.data?.categories || []) {
      const item = category.items.find((entry) => entry.id === id);
      if (item) return item;
    }
    return null;
  }

  // ---- Add items ----

  function addForm() {
    const input = el("textarea", {
      class: "form-control ck-add-input",
      rows: "1",
      placeholder: "Add items, one per line",
      "aria-label": "Add grocery items, one per line",
      maxlength: "6000"
    });
    const grow = () => {
      input.rows = Math.min(8, Math.max(1, input.value.split("\n").length));
    };
    input.addEventListener("input", grow);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    const form = el("form", {
      class: "ck-add-form",
      onsubmit: (event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) {
          input.focus();
          return;
        }
        run(async () => {
          const result = await api.post("/api/cooking/grocery/items", { text });
          input.value = "";
          grow();
          return result;
        }, {
          success: (result) => {
            const parts = [];
            if (result.added) parts.push(`${result.added} added`);
            if (result.merged) parts.push(`${result.merged} combined with items already on the list`);
            return parts.join(", ") + ".";
          }
        });
      }
    },
    input,
    el("button", { type: "submit", class: "button button-primary ck-add-button", disabled: state.busy }, icon("plus"), "Add")
    );
    return form;
  }

  // ---- One line of the note ----

  function editRow(item) {
    const input = el("input", {
      class: "form-control ck-edit-input",
      value: lineText(item),
      maxlength: "160",
      "aria-label": `Edit ${item.name}`
    });
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      const text = input.value.trim();
      state.editingId = null;
      if (!save || !text || text === lineText(item)) {
        draw();
        return;
      }
      run(() => api.patch(`/api/cooking/grocery/items/${item.id}`, { text }), { success: "Saved." });
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); finish(true); }
      if (event.key === "Escape") { event.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
    queueMicrotask(() => { input.focus(); input.select(); });
    return input;
  }

  function itemMenu(item) {
    const categories = state.data.allCategories || [];
    const select = el("select", {
      class: "form-control ck-move-select",
      "aria-label": `Category for ${item.name}`,
      disabled: item.locked || state.busy
    },
    categories.map((category) => el("option", { value: category.id, selected: category.id === item.category }, category.label)));
    select.addEventListener("change", () => {
      const category = select.value;
      const label = categories.find((entry) => entry.id === category)?.label || category;
      state.menuId = null;
      run(() => api.put("/api/cooking/grocery/category", { name: item.name, category }), {
        success: `Moved ${item.name} to ${label}. It will go there next time too.`
      });
    });
    return el("div", { class: "ck-item-menu" },
      el("label", { class: "ck-move-field" },
        el("span", { class: "ck-menu-label" }, "Move to"),
        select
      ),
      item.locked ? el("p", { class: "ck-menu-note muted" }, "Anything called pizza always goes in Frozen pizza.") : null,
      el("button", {
        type: "button",
        class: "button button-danger ck-delete-button",
        disabled: state.busy,
        onclick: () => {
          state.menuId = null;
          run(async () => {
            await api.delete(`/api/cooking/grocery/items/${item.id}`);
            return api.get("/api/cooking/grocery");
          }, { success: `Deleted ${item.name}.` });
        }
      }, icon("trash"), "Delete")
    );
  }

  function itemRow(item) {
    const checkbox = el("input", {
      type: "checkbox",
      class: "ck-check",
      checked: item.checked,
      "aria-label": item.checked ? `${lineText(item)}, checked` : lineText(item)
    });
    checkbox.addEventListener("change", async () => {
      const checked = checkbox.checked;
      item.checked = checked;
      row.classList.toggle("is-checked", checked);
      state.data.checkedCount += checked ? 1 : -1;
      drawToolbar();
      sometimes.draw();
      costco.draw();
      try {
        await api.patch(`/api/cooking/grocery/items/${item.id}`, { checked });
      } catch (error) {
        item.checked = !checked;
        checkbox.checked = !checked;
        row.classList.toggle("is-checked", !checked);
        state.data.checkedCount += checked ? -1 : 1;
        drawToolbar();
        sometimes.draw();
        costco.draw();
        say(error.message, "error");
      }
    });

    const editing = state.editingId === item.id;
    const menuOpen = state.menuId === item.id;
    const text = editing
      ? editRow(item)
      : el("button", {
        type: "button",
        class: "ck-item-text",
        "aria-label": `Edit ${lineText(item)}`,
        onclick: () => { state.editingId = item.id; state.menuId = null; draw(); }
      },
      item.amount ? el("span", { class: "ck-amount" }, item.amount) : null,
      el("span", { class: "ck-name" }, item.name),
      item.inPantry ? el("span", { class: "chip ck-pantry" }, "In pantry") : null
      );

    const row = el("li", { class: `ck-item${item.checked ? " is-checked" : ""}` },
      el("div", { class: "ck-item-line" },
        el("label", { class: "ck-check-target" }, checkbox),
        text,
        el("button", {
          type: "button",
          class: "ck-more-button",
          "aria-label": `More for ${item.name}`,
          "aria-expanded": menuOpen ? "true" : "false",
          onclick: () => { state.menuId = menuOpen ? null : item.id; state.editingId = null; draw(); }
        }, icon("more"))
      ),
      item.recipes.length ? el("p", { class: "ck-item-recipes" }, `For ${item.recipes.join(", ")}`) : null,
      menuOpen ? itemMenu(item) : null
    );
    return row;
  }

  // ---- Page ----

  const toolbar = el("div", { class: "ck-toolbar" });

  function drawToolbar() {
    const data = state.data;
    if (!data) return;
    setChildren(toolbar,
      el("p", { class: "ck-count muted" },
        data.total === 1 ? "1 item" : `${data.total} items`,
        data.checkedCount ? ` · ${data.checkedCount} checked` : ""),
      el("div", { class: "ck-toolbar-actions" },
        copyButton({
          ariaLabel: "Copy the grocery list as text (unchecked items)",
          iconNode: icon("copy"),
          getText: () => groceryText(state.data?.categories),
          onResult: ({ ok, empty, text }) => {
            if (empty) say("Nothing to copy: every item is checked.");
            else if (ok) say("Copied.");
            else { state.manualCopy = text; draw(); }
          }
        }),
        el("button", {
          type: "button",
          class: "button button-secondary",
          disabled: state.busy || !data.checkedCount,
          onclick: () => run(() => api.post("/api/cooking/grocery/clear-checked"), {
            success: (result) => result.removed === 1 ? "Cleared 1 checked item." : `Cleared ${result.removed} checked items.`
          })
        }, "Clear checked"),
        el("button", {
          type: "button",
          class: "button button-secondary ck-icon-only",
          "aria-label": "Refresh the list from the recipe website",
          disabled: state.busy,
          onclick: () => run(() => api.get("/api/cooking/grocery"), { success: "Up to date." })
        }, icon("sync"))
      )
    );
  }

  function draw() {
    if (disposed) return;
    if (state.loadError) {
      setChildren(body,
        el("div", { class: "card ck-problem" },
          el("h2", {}, "Can't load the grocery list"),
          el("p", {}, state.loadError.message),
          el("button", {
            type: "button",
            class: "button button-secondary",
            onclick: async () => { state.loadError = null; setChildren(body, el("p", { class: "muted" }, "Loading…")); await load(); draw(); }
          }, "Try again")
        )
      );
      return;
    }
    if (!state.data) {
      setChildren(body, el("p", { class: "muted" }, "Loading your grocery list…"));
      return;
    }
    drawToolbar();
    const data = state.data;
    setChildren(body,
      addForm(),
      status,
      data.sortWarning ? el("p", { class: "ck-warning" }, data.sortWarning) : null,
      toolbar,
      state.manualCopy ? manualCopyPanel(state.manualCopy, () => { state.manualCopy = null; draw(); }) : null,
      data.categories.length
        ? data.categories.map((category) => el("section", { class: "ck-category", "aria-labelledby": `ck-cat-${category.id}` },
          el("h2", { class: "ck-category-heading", id: `ck-cat-${category.id}` }, category.label),
          el("ul", { class: "ck-items card" }, category.items.map(itemRow))
        ))
        : el("div", { class: "card ck-empty" },
          el("p", {}, "Your grocery list is empty."),
          el("p", { class: "muted" }, "Add items above, or add a recipe's ingredients on your website."))
    );
    if (state.message) say(state.message.text, state.message.type);
    sometimes.draw();
    costco.draw();
  }

  draw();
  mealPlan?.start();
  if (groceryOn) load().then(draw);
  if (keptOn) {
    sometimes.load();
    costco.load();
  }

  // Pick up changes made on the website when you come back to the app.
  const onVisible = () => {
    if (groceryOn && document.visibilityState === "visible" && !state.busy && state.editingId === null && state.menuId === null) {
      load({ quiet: true }).then(draw);
    }
  };
  document.addEventListener("visibilitychange", onVisible);

  return () => {
    disposed = true;
    mealPlan?.dispose();
    sometimes.dispose();
    costco.dispose();
    document.removeEventListener("visibilitychange", onVisible);
  };
}
