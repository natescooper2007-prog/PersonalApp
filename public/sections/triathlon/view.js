// Triathlon: four packing checklists (Swim, Run, Bike, Race day).
// Packing view: tick items; Reset (with a confirm) unchecks one list, "Reset all
// lists" unchecks all four. Nothing is removed unless you delete it in Edit list,
// where items and groups can be added, renamed, reordered and deleted.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { sortableList } from "../../js/drag-list.js";

const KIND_KEY = "triathlon.kind";

function setChildren(node, ...children) {
  node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
}

let stylesheet = null;
function loadStylesheet() {
  stylesheet ||= new Promise((resolve) => {
    const link = el("link", { rel: "stylesheet", href: "/sections/triathlon/triathlon.css" });
    link.addEventListener("load", resolve);
    link.addEventListener("error", resolve);
    document.head.append(link);
  });
  return stylesheet;
}

export async function render(root, { api }) {
  await loadStylesheet();
  const state = {
    lists: null,
    loadError: null,
    kind: sessionStorage.getItem(KIND_KEY) || "swim",
    editing: false,
    busy: false,
    message: null,
    confirm: null,       // { type: "reset" | "reset-all" | "item" | "group", id }
    editItemId: null,
    editGroupId: null,
    focus: null          // selector to focus after the next draw
  };
  let disposed = false;
  const page = el("div", { class: "tri-page" });
  root.replaceChildren(page);

  let redrawAfterDrag = false;
  const sorter = sortableList({
    isBusy: () => state.busy,
    onIdle: () => { if (redrawAfterDrag) { redrawAfterDrag = false; draw(); } },
    targetLists: () => [...page.querySelectorAll(".tri-edit-list")],
    onMove: (id, index, listEl, fromEl) => {
      if (listEl.dataset.groupKey === fromEl.dataset.groupKey) moveItem(id, index, listEl.dataset.groupKey);
      else moveToGroup(id, index, fromEl.dataset.groupKey, listEl.dataset.groupKey);
    }
  });

  const current = () => state.lists?.find((list) => list.kind === state.kind) || state.lists?.[0];
  const groupIdOf = (key) => (key === "none" ? null : key);
  const say = (text, type = "info") => { state.message = text ? { text, type } : null; };

  async function run(action, { success } = {}) {
    if (state.busy) return;
    state.busy = true;
    say("");
    draw();
    try {
      const result = await action();
      if (result?.lists) state.lists = result.lists;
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
      state.lists = (await api.get("/api/triathlon")).lists;
      state.loadError = null;
      if (!state.lists.some((list) => list.kind === state.kind)) state.kind = state.lists[0]?.kind || "swim";
    } catch (error) {
      state.loadError = error;
    }
  }

  function sectionOf(list, key) {
    return list.groups.find((group) => (group.id ?? "none") === key);
  }

  // Moves an item within its group and saves that group's order.
  function moveItem(id, index, key) {
    const list = current();
    const section = sectionOf(list, key);
    if (!section) return;
    const ids = section.items.map((item) => item.id).filter((entry) => entry !== id);
    ids.splice(Math.max(0, Math.min(index, ids.length)), 0, id);
    const byId = new Map(section.items.map((item) => [item.id, item]));
    section.items = ids.map((entry) => byId.get(entry));
    run(() => api.put(`/api/triathlon/${list.kind}/order`, { groupId: groupIdOf(key), ids }), { success: "Order saved." });
  }

  // Drag into another group: update the screen at once, then save.
  function moveToGroup(id, index, fromKey, toKey) {
    const list = current();
    const from = sectionOf(list, fromKey);
    const to = sectionOf(list, toKey);
    const item = from?.items.find((entry) => entry.id === id);
    if (!item || !to) return;
    from.items = from.items.filter((entry) => entry.id !== id);
    to.items.splice(Math.max(0, Math.min(index, to.items.length)), 0, item);
    const name = to.name || "No group";
    run(() => api.post(`/api/triathlon/items/${id}/move`, { groupId: groupIdOf(toKey), index }), { success: `Moved to ${name}.` });
  }

  function moveGroup(id, delta) {
    const list = current();
    const named = list.groups.filter((group) => group.id);
    const index = named.findIndex((group) => group.id === id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= named.length) return;
    const ids = named.map((group) => group.id);
    [ids[index], ids[target]] = [ids[target], ids[index]];
    state.focus = `[data-group-id="${id}"] .tri-group-name`;
    run(() => api.put(`/api/triathlon/${list.kind}/group-order`, { ids }), { success: "Group moved." });
  }

  // ---- Shared bits ----

  function confirmPanel(text, confirmLabel, onConfirm, { danger = false } = {}) {
    return el("div", { class: "card tri-confirm", role: "alertdialog", "aria-label": text },
      el("p", {}, text),
      el("div", { class: "tri-button-row" },
        el("button", { type: "button", class: `button ${danger ? "button-danger" : "button-primary"}`, disabled: state.busy, onclick: onConfirm }, confirmLabel),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirm = null; draw(); } }, "Cancel")
      )
    );
  }

  function addForm({ placeholder, label, onAdd }) {
    const input = el("input", { class: "form-control", placeholder, "aria-label": label, maxlength: "200", autocomplete: "off" });
    return el("form", {
      class: "tri-add-form",
      onsubmit: (event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) { input.focus(); return; }
        onAdd(text, input);
      }
    }, input, el("button", { type: "submit", class: "button button-secondary", disabled: state.busy }, icon("plus"), "Add"));
  }

  // ---- Packing view ----

  function packRow(list, item) {
    const box = el("input", { type: "checkbox", checked: item.checked });
    box.addEventListener("change", async () => {
      const checked = box.checked;
      item.checked = checked;
      list.checked += checked ? 1 : -1;
      row.classList.toggle("is-checked", checked);
      drawProgress();
      try {
        await api.patch(`/api/triathlon/items/${item.id}`, { checked });
      } catch (error) {
        item.checked = !checked;
        list.checked += checked ? -1 : 1;
        box.checked = !checked;
        row.classList.toggle("is-checked", !checked);
        drawProgress();
        say(error.message, "error");
        drawStatus();
      }
    });
    const row = el("li", { class: `tri-row${item.checked ? " is-checked" : ""}` },
      el("label", { class: "tri-check-label" }, box, el("span", {}, item.title))
    );
    return row;
  }

  // ---- Edit view ----

  function itemEditPanel(list, section, item, index) {
    const input = el("input", { class: "form-control", value: item.title, maxlength: "200", "aria-label": `Rename ${item.title}` });
    const named = list.groups.filter((group) => group.id);
    const groupSelect = named.length
      ? el("select", { class: "form-control", "aria-label": "Group" },
        el("option", { value: "", selected: section.id === null }, "No group"),
        named.map((group) => el("option", { value: group.id, selected: group.id === section.id }, group.name)))
      : null;
    const save = () => {
      const changes = {};
      const title = input.value.trim();
      if (title && title !== item.title) changes.title = title;
      const groupId = groupSelect ? groupSelect.value || null : section.id;
      if (groupId !== section.id) changes.groupId = groupId;
      if (!Object.keys(changes).length) { state.editItemId = null; draw(); return; }
      run(async () => {
        const result = await api.patch(`/api/triathlon/items/${item.id}`, changes);
        state.editItemId = null;
        return result;
      }, { success: "Saved." });
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); save(); }
      if (event.key === "Escape") { event.preventDefault(); state.editItemId = null; draw(); }
    });
    const key = section.id ?? "none";
    return el("div", { class: "tri-edit-panel" },
      input,
      groupSelect ? el("label", { class: "tri-field" }, el("span", {}, "Group"), groupSelect) : null,
      el("div", { class: "tri-button-row" },
        el("button", { type: "button", class: "button button-primary", disabled: state.busy, onclick: save }, "Save"),
        el("button", { type: "button", class: "button button-secondary", disabled: state.busy || index === 0, onclick: () => moveItem(item.id, index - 1, key) }, "Move up"),
        el("button", { type: "button", class: "button button-secondary", disabled: state.busy || index === section.items.length - 1, onclick: () => moveItem(item.id, index + 1, key) }, "Move down"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editItemId = null; draw(); } }, "Cancel")
      )
    );
  }

  function editRow(list, section, item, index) {
    const row = el("li", { class: "tri-edit-row", "data-item-id": item.id });
    if (state.confirm?.type === "item" && state.confirm.id === item.id) {
      setChildren(row, confirmPanel(`Delete “${item.title}”?`, "Delete", () => run(async () => {
        const result = await api.delete(`/api/triathlon/items/${item.id}`);
        state.confirm = null;
        return result;
      }, { success: `Deleted ${item.title}.` }), { danger: true }));
      return row;
    }
    const handle = el("button", { type: "button", class: "tri-icon-button tri-handle", "aria-label": `Reorder ${item.title}. Drag, or use the up and down arrow keys.` }, icon("grip"));
    handle.addEventListener("pointerdown", (event) => sorter.start(event, row));
    handle.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const target = index + (event.key === "ArrowUp" ? -1 : 1);
      if (target < 0 || target >= section.items.length || state.busy) return;
      state.focus = `[data-item-id="${item.id}"] .tri-handle`;
      moveItem(item.id, target, section.id ?? "none");
    });
    const editing = state.editItemId === item.id;
    if (editing) state.focus ||= `[data-item-id="${item.id}"] .tri-edit-panel input`;
    setChildren(row,
      el("div", { class: "tri-edit-line" },
        handle,
        el("button", {
          type: "button",
          class: "tri-edit-title",
          "aria-label": `Edit ${item.title}`,
          "aria-expanded": editing ? "true" : "false",
          onclick: () => { state.editItemId = editing ? null : item.id; state.editGroupId = null; state.confirm = null; draw(); }
        }, item.title),
        el("button", {
          type: "button",
          class: "tri-icon-button tri-trash",
          "aria-label": `Delete ${item.title}`,
          onclick: () => { state.confirm = { type: "item", id: item.id }; state.editItemId = null; draw(); }
        }, icon("trash"))
      ),
      editing ? itemEditPanel(list, section, item, index) : null
    );
    return row;
  }

  function groupHeader(list, section) {
    const named = list.groups.filter((group) => group.id);
    const index = named.findIndex((group) => group.id === section.id);
    if (state.confirm?.type === "group" && state.confirm.id === section.id) {
      const count = section.items.length;
      return confirmPanel(
        count ? `Delete the group “${section.name}” and its ${count === 1 ? "1 item" : `${count} items`}?` : `Delete the empty group “${section.name}”?`,
        "Delete group",
        () => run(async () => {
          const result = await api.delete(`/api/triathlon/groups/${section.id}`);
          state.confirm = null;
          return result;
        }, { success: `Deleted the group ${section.name}.` }),
        { danger: true }
      );
    }
    const editing = state.editGroupId === section.id;
    let panel = null;
    if (editing) {
      const input = el("input", { class: "form-control", value: section.name, maxlength: "60", "aria-label": `Rename the group ${section.name}` });
      const save = () => {
        const name = input.value.trim();
        if (!name || name === section.name) { state.editGroupId = null; draw(); return; }
        run(async () => {
          const result = await api.patch(`/api/triathlon/groups/${section.id}`, { name });
          state.editGroupId = null;
          return result;
        }, { success: "Group renamed." });
      };
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); save(); }
        if (event.key === "Escape") { event.preventDefault(); state.editGroupId = null; draw(); }
      });
      state.focus ||= `[data-group-id="${section.id}"] .tri-edit-panel input`;
      panel = el("div", { class: "tri-edit-panel" },
        input,
        el("div", { class: "tri-button-row" },
          el("button", { type: "button", class: "button button-primary", disabled: state.busy, onclick: save }, "Save"),
          el("button", { type: "button", class: "button button-secondary", disabled: state.busy || index === 0, onclick: () => moveGroup(section.id, -1) }, "Move up"),
          el("button", { type: "button", class: "button button-secondary", disabled: state.busy || index === named.length - 1, onclick: () => moveGroup(section.id, 1) }, "Move down"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editGroupId = null; draw(); } }, "Cancel")
        )
      );
    }
    return el("div", { class: "tri-group-edit" },
      el("div", { class: "tri-group-line" },
        el("button", {
          type: "button",
          class: "tri-group-name",
          "aria-label": `Rename or move the group ${section.name}`,
          "aria-expanded": editing ? "true" : "false",
          onclick: () => { state.editGroupId = editing ? null : section.id; state.editItemId = null; state.confirm = null; draw(); }
        }, el("span", {}, section.name), icon("edit")),
        el("button", {
          type: "button",
          class: "tri-icon-button tri-trash",
          "aria-label": `Delete the group ${section.name}`,
          onclick: () => { state.confirm = { type: "group", id: section.id }; state.editGroupId = null; draw(); }
        }, icon("trash"))
      ),
      panel
    );
  }

  // ---- Page ----

  const progressSlot = el("div", { class: "tri-progress" });
  const statusNode = el("p", { class: "tri-status", role: "status" });

  function drawStatus() {
    statusNode.textContent = state.message?.text || "";
    statusNode.className = `tri-status${state.message?.type === "error" ? " is-error" : ""}`;
  }

  function drawProgress() {
    const list = current();
    if (!list) return;
    const bar = el("div", { class: "tri-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(list.total), "aria-valuenow": String(list.checked), "aria-label": `${list.title} packed` },
      el("div", { class: "tri-bar-fill" }));
    bar.firstChild.style.width = list.total ? `${(list.checked / list.total) * 100}%` : "0%";
    setChildren(progressSlot,
      el("p", { class: "tri-progress-text" },
        list.total && list.checked === list.total ? "All packed" : `${list.checked} of ${list.total} packed`),
      bar
    );
    for (const tab of page.querySelectorAll("[data-kind]")) {
      const entry = state.lists.find((item) => item.kind === tab.dataset.kind);
      tab.querySelector(".tri-tab-count").textContent = `${entry.checked}/${entry.total}`;
    }
    const reset = page.querySelector(".tri-reset");
    if (reset) reset.disabled = state.busy || !list.checked;
    const resetAll = page.querySelector(".tri-reset-all");
    if (resetAll) resetAll.disabled = state.busy || !state.lists.some((entry) => entry.checked);
  }

  function draw() {
    if (disposed) return;
    if (sorter.isDragging()) { redrawAfterDrag = true; return; }
    if (state.loadError) {
      setChildren(page, el("div", { class: "card tri-problem" },
        el("p", {}, state.loadError.message),
        el("button", { type: "button", class: "button button-secondary", onclick: async () => { await load(); draw(); } }, "Try again")));
      return;
    }
    if (!state.lists) {
      setChildren(page, el("p", { class: "muted" }, "Loading your checklists…"));
      return;
    }
    const list = current();
    const tabs = el("div", { class: "segmented-control tri-tabs", role: "tablist", "aria-label": "Checklists" },
      state.lists.map((entry) => el("button", {
        type: "button",
        role: "tab",
        "data-kind": entry.kind,
        class: `segmented-tab tri-tab${entry.kind === list.kind ? " active" : ""}`,
        "aria-selected": entry.kind === list.kind ? "true" : "false",
        onclick: () => {
          state.kind = entry.kind;
          sessionStorage.setItem(KIND_KEY, entry.kind);
          state.confirm = null; state.editItemId = null; state.editGroupId = null; say("");
          draw();
        }
      }, el("span", { class: "tri-tab-label" }, entry.title), el("span", { class: "tri-tab-count" }, `${entry.checked}/${entry.total}`)))
    );

    const header = el("div", { class: "tri-header" },
      state.editing ? el("h2", { class: "tri-editing-title" }, `Editing ${list.title}`) : progressSlot,
      el("div", { class: "tri-button-row tri-header-actions" },
        state.editing ? null : el("button", {
          type: "button",
          class: "button button-secondary tri-reset",
          onclick: () => { state.confirm = { type: "reset" }; draw(); }
        }, icon("restore"), "Reset"),
        el("button", {
          type: "button",
          class: `button ${state.editing ? "button-primary" : "button-secondary"}`,
          onclick: () => {
            state.editing = !state.editing;
            state.confirm = null; state.editItemId = null; state.editGroupId = null; say("");
            draw();
          }
        }, state.editing ? "Done" : [icon("edit"), "Edit list"])
      )
    );

    const resetConfirm = state.confirm?.type === "reset"
      ? confirmPanel(
        `Uncheck all ${list.checked} checked ${list.checked === 1 ? "item" : "items"} in ${list.title}? Nothing is removed.`,
        "Uncheck all",
        () => run(async () => {
          const result = await api.post(`/api/triathlon/${list.kind}/reset`);
          state.confirm = null;
          return result;
        }, { success: (result) => `${list.title}: unchecked ${result.unchecked} ${result.unchecked === 1 ? "item" : "items"}.` }))
      : null;

    const sections = list.groups.filter((section) => state.editing
      ? section.id !== null || section.items.length || !list.groups.some((group) => group.id)
      : section.items.length);

    const body = sections.map((section) => {
      const key = section.id ?? "none";
      if (!state.editing) {
        const done = section.items.filter((item) => item.checked).length;
        return el("section", { class: "tri-section", "aria-label": section.name || list.title },
          section.name ? el("h3", { class: "tri-group-heading" }, el("span", {}, section.name), el("span", { class: "tri-group-count" }, `${done}/${section.items.length}`)) : null,
          el("ul", { class: "card tri-list" }, section.items.map((item) => packRow(list, item)))
        );
      }
      return el("section", { class: "tri-section", "data-group-id": section.id || undefined, "aria-label": section.name || `${list.title} items` },
        section.name ? groupHeader(list, section) : null,
        el("ul", { class: "card tri-list tri-edit-list", "data-group-key": key },
          section.items.length
            ? section.items.map((item, index) => editRow(list, section, item, index))
            : el("li", { class: "tri-empty muted" }, "No items in this group yet.")),
        addForm({
          placeholder: section.name ? `Add to ${section.name}` : `Add to ${list.title}`,
          label: section.name ? `Add an item to ${section.name}` : `Add an item to ${list.title}`,
          onAdd: (title, input) => run(async () => {
            const result = await api.post(`/api/triathlon/${list.kind}/items`, { title, groupId: section.id });
            input.value = "";
            state.focus = `[data-group-key="${key}"] + .tri-add-form input`;
            return result;
          }, { success: `Added ${title}.` })
        })
      );
    });

    const editFooter = state.editing
      ? el("div", { class: "tri-edit-footer" },
        el("h3", { class: "tri-group-heading" }, "New group"),
        addForm({
          placeholder: "Group name, e.g. Transition",
          label: `Add a group to ${list.title}`,
          onAdd: (name, input) => run(async () => {
            const result = await api.post(`/api/triathlon/${list.kind}/groups`, { name });
            input.value = "";
            return result;
          }, { success: `Added the group ${name}.` })
        }),
        el("button", {
          type: "button",
          class: "button button-secondary tri-restore",
          disabled: state.busy,
          onclick: () => run(() => api.post(`/api/triathlon/${list.kind}/restore-defaults`), {
            success: (result) => result.added
              ? `Added back ${result.added} default ${result.added === 1 ? "item" : "items"}.`
              : "All the default items are already on this list."
          })
        }, icon("restore"), "Restore default items"),
        el("p", { class: "muted tri-footnote" }, "Restore only adds back default items you deleted; it never removes anything.")
      )
      : el("div", { class: "tri-footer" },
        state.confirm?.type === "reset-all"
          ? confirmPanel("Uncheck every item in all four lists? Nothing is removed.", "Uncheck all lists", () => run(async () => {
            const result = await api.post("/api/triathlon/reset-all");
            state.confirm = null;
            return result;
          }, { success: (result) => `All lists: unchecked ${result.unchecked} ${result.unchecked === 1 ? "item" : "items"}.` }))
          : el("button", {
            type: "button",
            class: "button button-secondary tri-reset-all",
            onclick: () => { state.confirm = { type: "reset-all" }; draw(); }
          }, icon("restore"), "Reset all lists")
      );

    setChildren(page, tabs, header, resetConfirm, statusNode,
      list.total || state.editing ? body : el("p", { class: "card muted" }, "This list is empty. Tap Edit list to add items."),
      editFooter);
    drawStatus();
    drawProgress();
    if (state.focus) {
      const target = page.querySelector(state.focus);
      if (!state.busy) state.focus = null;
      target?.focus();
    }
  }

  draw();
  await load();
  draw();
  return () => { disposed = true; sorter.dispose(); };
}
