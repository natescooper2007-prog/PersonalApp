// Copies text to the clipboard: the Clipboard API first, then a hidden
// textarea with execCommand("copy") for browsers that block it.
// Returns true when the text was copied; false means show it for copying by hand.
import { el } from "../../js/ui.js";

export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Blocked or not allowed: try the fallback.
  }
  const buffer = el("textarea", { class: "ck-copy-buffer", readonly: true, "aria-hidden": "true", tabindex: "-1" });
  buffer.value = text;
  document.body.append(buffer);
  const active = document.activeElement;
  try {
    buffer.select();
    buffer.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    buffer.remove();
    active?.focus?.({ preventScroll: true });
  }
}

// Last resort: the text, selected, in a panel with a Close button.
export function manualCopyPanel(text, onClose) {
  const area = el("textarea", { class: "form-control ck-manual-copy", readonly: true, rows: String(Math.min(12, text.split("\n").length + 1)), "aria-label": "List as text" });
  area.value = text;
  queueMicrotask(() => { area.focus(); area.select(); });
  return el("div", { class: "card ck-manual-panel", role: "group", "aria-label": "Copy by hand" },
    el("p", {}, "Your browser blocked copying. The text is selected below: copy it from here."),
    area,
    el("button", { type: "button", class: "button button-secondary", onclick: onClose }, "Close")
  );
}

// Button that shows "Copied" for a moment after a successful copy.
export function copyButton({ label = "Copy", ariaLabel, getText, onResult, iconNode }) {
  let timer = null;
  const text = el("span", {}, label);
  const button = el("button", {
    type: "button",
    class: "button button-secondary ck-copy-button",
    "aria-label": ariaLabel,
    onclick: async () => {
      const value = getText();
      if (!value) {
        onResult?.({ ok: false, empty: true });
        return;
      }
      const ok = await copyText(value);
      if (ok) {
        clearTimeout(timer);
        text.textContent = "Copied";
        button.classList.add("is-copied");
        timer = setTimeout(() => { text.textContent = label; button.classList.remove("is-copied"); }, 2000);
      }
      onResult?.({ ok, text: value });
    }
  }, iconNode, text);
  return button;
}
