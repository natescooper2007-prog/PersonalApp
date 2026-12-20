// Show and copy a saved password. It's fetched from the server only when asked
// for, kept in memory only while shown, and the clipboard is cleared after 30
// seconds if it still holds it (when the browser lets the page read it).
import { API } from "./common.js";

const SHOW_MS = 30000;

export async function fetchPassword(api, id) {
  return (await api.post(`${API}/accounts/${id}/password`)).password;
}

export async function copyText(value, { clearAfter = false } = {}) {
  if (!navigator.clipboard?.writeText) throw new Error("This browser can't copy from the page.");
  await navigator.clipboard.writeText(value);
  if (clearAfter) {
    setTimeout(async () => {
      try {
        if ((await navigator.clipboard.readText()) === value) await navigator.clipboard.writeText("");
      } catch { /* not allowed to read the clipboard: leave it */ }
    }, SHOW_MS);
  }
}

// Shown passwords, by account ID; each hides itself after 30 s or when the app is hidden.
export function createReveals(onChange) {
  const shown = new Map();
  const hide = (id) => {
    const entry = shown.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    shown.delete(id);
    onChange();
  };
  const hideAll = () => { for (const id of [...shown.keys()]) hide(id); };
  const onHidden = () => { if (document.visibilityState === "hidden") hideAll(); };
  document.addEventListener("visibilitychange", onHidden);
  return {
    get: (id) => shown.get(id)?.value ?? null,
    show(id, value) {
      hide(id);
      shown.set(id, { value, timer: setTimeout(() => hide(id), SHOW_MS) });
      onChange();
    },
    hide,
    dispose() {
      for (const entry of shown.values()) clearTimeout(entry.timer);
      shown.clear();
      document.removeEventListener("visibilitychange", onHidden);
    }
  };
}
