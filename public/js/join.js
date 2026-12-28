// /join?token=…: create an account from a one-time invite, then go to Home.
import "./register-sw.js";
import { timeZoneOptions } from "./time-zones.js";

const form = document.querySelector("[data-join-form]");
const intro = document.querySelector("[data-intro]");
const errorBox = document.querySelector("[data-error]");
const submit = form.querySelector('button[type="submit"]');
const token = new URLSearchParams(location.search).get("token") || "";

form.timeZone.append(...timeZoneOptions("America/Toronto"));

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

async function check() {
  try {
    const response = await fetch(`/api/auth/invite?token=${encodeURIComponent(token)}`, { credentials: "same-origin" });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || "Couldn't check the invite. Try again.");
    if (!data.valid) {
      intro.textContent = "This invite link has expired or was already used. Ask the person who sent it for a new one.";
      return;
    }
    intro.textContent = "Pick a username and password. You'll use them to log in.";
    form.hidden = false;
    form.username.focus();
  } catch (error) {
    intro.textContent = error instanceof TypeError ? "Can't reach the server. Check your connection." : error.message;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  if (form.password.value !== form.repeat.value) return showError("The passwords don't match.");
  submit.disabled = true;
  try {
    const response = await fetch("/api/auth/join", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token,
        username: form.username.value.trim().toLowerCase(),
        password: form.password.value,
        timeZone: form.timeZone.value
      })
    });
    if (response.ok) {
      location.replace("/");
      return;
    }
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || "Couldn't create the account. Try again.");
  } catch (error) {
    showError(error instanceof TypeError ? "Can't reach the server. Check your connection." : error.message);
    submit.disabled = false;
  }
});

check();
