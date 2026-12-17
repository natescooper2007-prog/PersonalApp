import "./register-sw.js";

const form = document.querySelector("[data-login-form]");
const errorBox = document.querySelector("[data-error]");
const submit = form.querySelector('button[type="submit"]');

// Only return to a page on this site.
function nextPath() {
  const next = new URLSearchParams(location.search).get("next");
  if (!next) return "/";
  const url = new URL(next, location.origin);
  return url.origin === location.origin ? url.pathname + url.search + url.hash : "/";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  submit.disabled = true;
  try {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: form.username.value,
        password: form.password.value
      })
    });
    if (response.ok) {
      location.replace(nextPath());
      return;
    }
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || "Login failed. Try again.");
  } catch (error) {
    errorBox.textContent = error instanceof TypeError
      ? "Can't reach the server. Check your connection."
      : error.message;
    errorBox.hidden = false;
    submit.disabled = false;
  }
});
