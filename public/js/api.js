// Fetch helper for /api. A 401 anywhere sends you to the login page and back.

async function request(method, url, body) {
  const hasBody = body !== undefined;
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: hasBody ? { "Content-Type": "application/json" } : {},
    body: hasBody ? JSON.stringify(body) : undefined
  });

  if (response.status === 401 && !url.startsWith("/api/auth/")) {
    const next = location.pathname + location.search;
    location.assign(`/login?next=${encodeURIComponent(next)}`);
    return new Promise(() => {}); // the page is going away; never resolve
  }
  if (response.status === 204) return null;

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

export const api = {
  get: (url) => request("GET", url),
  post: (url, body = {}) => request("POST", url, body),
  put: (url, body = {}) => request("PUT", url, body),
  patch: (url, body = {}) => request("PATCH", url, body),
  delete: (url) => request("DELETE", url)
};
