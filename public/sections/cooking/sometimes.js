// Kept lists under the grocery list: "Sometimes need" (things bought now and
// then) and "Costco", which works the same way. Stored in the hub only and
// kept until deleted. "+" adds an item to the recipe site's
// grocery list (it stays here) and an "On list" badge shows while it is there,
// unchecked. A–Z by default; dragging or Move up/down switches to your order.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { copyButton, manualCopyPanel } from "./copy.js";
import { sometimesText } from "./text-format.js";
import { sortableList } from "../../js/drag-list.js";

function setChildren(node, ...children) {
  node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
}

const LISTS = {
  sometimes: {
    url: "/api/cooking/sometimes",
    heading: "Sometimes need",
    hint: "Things you buy now and then. Tap + to put one on the grocery list; it stays here.",
    addLabel: "Add things you sometimes need, one per line",
    deleteFrom: "Sometimes need",
    copyLabel: "Copy the Sometimes list as text",
    empty: "Nothing here yet. Add things you buy now and then, like dish soap or batteries."
  },
  costco: {
    url: "/api/cooking/costco",
    heading: "Costco",
    hint: "Things you get at Costco. Tap + to put one on the grocery list; it stays here.",
    addLabel: "Add things you get at Costco, one per line",
    deleteFrom: "Costco",
    copyLabel: "Copy the Costco list as text",
    empty: "Nothing here yet. Add things you get at Costco, like paper towels or coffee."
  }
};

// list: "sometimes" or "costco".
// getGroceryKeys(): Set of name keys of unchecked grocery items, or null if the list isn't loaded.
// onGroceryChange(data): the sorted grocery list after "+".
export function createSometimes({ api, getGroceryKeys, onGroceryChange, list = "sometimes" }) {
  const config = LISTS[list];
  const headingId = `ck-${list}-heading`;
  const state = {
    items: null,
    customOrder: false,
    loadError: null,
    busy: false,
    message: null,
    editingId: null,
    confirmId: null,
    manualCopy: null,
    focusHandleId: null,
    focusEdit: false
  };
  let disposed = false;

  const node = el("section", { class: "ck-sometimes", "aria-labelledby": headingId, "data-list": list });
  const listSlot = el("div", { class: "ck-sometimes-body" });
  const status = el("p", { class: "ck-status", role: "status" });

  let redrawAfterDrag = false;
  const sorter = sortableList({
    isBusy: () => state.busy,
    onIdle: () => { if (redrawAfterDrag) { redrawAfterDrag = false; draw(); } },
    onMove: (id, index) => move(id, index)
  });

  function say(text, type = "info") {
    state.message = text ? { text, type } : null;
    status.textContent = text || "";
    status.className = `ck-status${type === "error" ? " is-error" : ""}`;
  }

  function apply(result) {
    if (result?.items) {
      state.items = result.items;
      state.customOrder = result.customOrder;
    }
  }

  async function run(action, { success } = {}) {
    if (state.busy) return;
    state.busy = true;
    say("");
    draw();
    try {
      const result = await action();
      if (success) say(typeof success === "function" ? success(result) : success);
    } catch (error) {
      say(error.message, "error");
      if (error.status === 404 || error.status === 409) await load();
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  async function load() {
    try {
      apply(await api.get(config.url));
      state.loadError = null;
    } catch (error) {
      state.loadError = error;
    }
  }

  // Saves the whole order with one item moved; the list updates first so it feels instant.
  function move(id, index) {
    const previous = state.items;
    const items = previous.filter((item) => item.id !== id);
    const moved = previous.find((item) => item.id === id);
    if (!moved) return;
    items.splice(Math.max(0, Math.min(index, items.length)), 0, moved);
    state.items = items;
    state.focusHandleId = document.activeElement?.closest?.(".ck-some-item")?.dataset.itemId === id ? id : state.focusHandleId;
    run(async () => {
      try {
        apply(await api.put(`${config.url}/order`, { ids: items.map((item) => item.id) }));
      } catch (error) {
        state.items = previous;
        throw error;
      }
    }, { success: `Moved ${moved.name}.` });
  }

  let addButton = null;
  function addForm() {
    const input = el("textarea", {
      class: "form-control ck-add-input",
      rows: "1",
      placeholder: "Add things, one per line",
      "aria-label": config.addLabel,
      maxlength: "6000"
    });
    const grow = () => { input.rows = Math.min(8, Math.max(1, input.value.split("\n").length)); };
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
        if (!text) { input.focus(); return; }
        run(async () => {
          const result = await api.post(config.url, { text });
          apply(result);
          input.value = "";
          grow();
          return result;
        }, {
          success: (result) => [
            result.added ? `${result.added} added` : null,
            result.skipped ? `${result.skipped} already on the list` : null
          ].filter(Boolean).join(", ") + "."
        });
      }
    },
    input,
    (addButton = el("button", { type: "submit", class: "button button-primary ck-add-button" }, icon("plus"), "Add")));
    return form;
  }

  function editPanel(item, index) {
    const input = el("input", { class: "form-control ck-edit-input", value: item.name, maxlength: "120", "aria-label": `Rename ${item.name}` });
    const save = () => {
      const name = input.value.trim();
      if (!name || name === item.name) { state.editingId = null; draw(); return; }
      run(async () => {
        apply(await api.patch(`${config.url}/${item.id}`, { name }));
        state.editingId = null;
      }, { success: "Saved." });
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); save(); }
      if (event.key === "Escape") { event.preventDefault(); state.editingId = null; draw(); }
    });
    if (state.focusEdit) {
      state.focusEdit = false;
      queueMicrotask(() => { input.focus(); input.select(); });
    }
    const last = state.items.length - 1;
    return el("div", { class: "ck-some-edit" },
      input,
      el("div", { class: "ck-menu-row" },
        el("button", { type: "button", class: "button button-primary", disabled: state.busy, onclick: save }, "Save"),
        el("button", { type: "button", class: "button button-secondary", disabled: state.busy || index === 0, onclick: () => move(item.id, index - 1) }, "Move up"),
        el("button", { type: "button", class: "button button-secondary", disabled: state.busy || index === last, onclick: () => move(item.id, index + 1) }, "Move down"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editingId = null; draw(); } }, "Done")
      )
    );
  }

  function itemRow(item, index, onListKeys) {
    const onList = Boolean(onListKeys?.has(item.key));
    const row = el("li", { class: "ck-some-item", "data-item-id": item.id });

    if (state.confirmId === item.id) {
      setChildren(row, el("div", { class: "ck-some-confirm", role: "group", "aria-label": `Delete ${item.name}` },
        el("p", {}, `Delete “${item.name}” from ${config.deleteFrom}?`),
        el("div", { class: "ck-menu-row" },
          el("button", {
            type: "button",
            class: "button button-danger",
            disabled: state.busy,
            onclick: () => run(async () => {
              apply(await api.delete(`${config.url}/${item.id}`));
              state.confirmId = null;
            }, { success: `Deleted ${item.name}.` })
          }, "Delete"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirmId = null; draw(); } }, "Cancel")
        )
      ));
      return row;
    }

    const handle = el("button", {
      type: "button",
      class: "ck-handle",
      "aria-label": `Reorder ${item.name}. Drag, or use the up and down arrow keys.`
    }, icon("grip"));
    handle.addEventListener("pointerdown", (event) => sorter.start(event, row));
    handle.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const target = index + (event.key === "ArrowUp" ? -1 : 1);
      if (target < 0 || target >= state.items.length || state.busy) return;
      state.focusHandleId = item.id;
      move(item.id, target);
    });

    setChildren(row,
      el("div", { class: "ck-item-line" },
        handle,
        state.editingId === item.id
          ? null
          : el("button", {
            type: "button",
            class: "ck-item-text",
            "aria-label": `Edit ${item.name}`,
            onclick: () => { state.editingId = item.id; state.focusEdit = true; state.confirmId = null; draw(); }
          }, el("span", { class: "ck-name" }, item.name), onList ? el("span", { class: "chip ck-on-list" }, "On list") : null),
        state.editingId === item.id ? el("span", { class: "ck-item-text ck-name" }, item.name) : null,
        el("button", {
          type: "button",
          class: "ck-row-button ck-plus-button",
          "aria-label": onList ? `${item.name} is on the grocery list` : `Add ${item.name} to the grocery list`,
          disabled: onList || state.busy,
          onclick: () => run(async () => {
            const data = await api.post(`${config.url}/${item.id}/add-to-grocery`);
            onGroceryChange(data);
          }, { success: `Added ${item.name} to the grocery list.` })
        }, icon(onList ? "check" : "plus")),
        el("button", {
          type: "button",
          class: "ck-row-button ck-trash-button",
          "aria-label": `Delete ${item.name}`,
          onclick: () => { state.confirmId = item.id; state.editingId = null; draw(); }
        }, icon("trash"))
      ),
      state.editingId === item.id ? editPanel(item, index) : null
    );
    return row;
  }

  function draw() {
    if (disposed) return;
    if (sorter.isDragging()) { redrawAfterDrag = true; return; }
    const focusId = state.focusHandleId;
    if (state.loadError) {
      setChildren(listSlot, el("p", { class: "ck-status is-error" }, state.loadError.message));
    } else if (!state.items) {
      setChildren(listSlot, el("p", { class: "muted" }, "Loading…"));
    } else {
      const keys = getGroceryKeys();
      setChildren(listSlot,
        el("div", { class: "ck-toolbar" },
          el("p", { class: "ck-count muted" }, state.items.length === 1 ? "1 item" : `${state.items.length} items`,
            state.customOrder ? " · your order" : " · A to Z"),
          el("div", { class: "ck-toolbar-actions" },
            state.customOrder ? el("button", {
              type: "button",
              class: "button button-secondary",
              disabled: state.busy,
              onclick: () => run(async () => apply(await api.post(`${config.url}/sort-az`)), { success: "Sorted A to Z." })
            }, "Sort A–Z") : null,
            copyButton({
              ariaLabel: config.copyLabel,
              iconNode: icon("copy"),
              getText: () => sometimesText(state.items),
              onResult: ({ ok, empty, text }) => {
                if (empty) say("Nothing to copy yet.");
                else if (ok) say("Copied.");
                else { state.manualCopy = text; draw(); }
              }
            })
          )
        ),
        state.manualCopy ? manualCopyPanel(state.manualCopy, () => { state.manualCopy = null; draw(); }) : null,
        state.items.length
          ? el("ul", { class: "ck-items ck-some-list card" }, state.items.map((item, index) => itemRow(item, index, keys)))
          : el("p", { class: "card ck-empty muted" }, config.empty)
      );
    }
    addButton.disabled = state.busy;
    if (state.message) say(state.message.text, state.message.type);
    if (focusId) {
      // Kept until the save finishes: the list is redrawn again then.
      if (!state.busy) state.focusHandleId = null;
      node.querySelector(`.ck-some-item[data-item-id="${CSS.escape(focusId)}"] .ck-handle`)?.focus();
    }
  }

  // Heading, add box and status are built once, so typing survives redraws.
  setChildren(node,
    el("h2", { class: "ck-sometimes-heading", id: headingId }, config.heading),
    el("p", { class: "ck-sometimes-hint muted" }, config.hint),
    addForm(),
    status,
    listSlot
  );

  return {
    node,
    draw,
    async load() { await load(); draw(); },
    dispose() { disposed = true; sorter.dispose(); }
  };
}
