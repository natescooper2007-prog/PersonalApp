// Fetch helper for /api. A 401 anywhere sends you to the login page and back.

async function handleResponse(response, url) {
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
    error.data = data;
    throw error;
  }
  return data;
}

async function request(method, url, body, { timeoutMs } = {}) {
  const hasBody = body !== undefined;
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: hasBody ? { "Content-Type": "application/json" } : {},
    body: hasBody ? JSON.stringify(body) : undefined,
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
  });

  return handleResponse(response, url);
}

async function uploadPdf(url, file) {
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/pdf",
      "X-File-Name": encodeURIComponent(file.name)
    },
    body: file
  });
  return handleResponse(response, url);
}

// A text file (a CSV) as the request body.
async function uploadText(url, text, type = "text/csv") {
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": type },
    body: text
  });
  return handleResponse(response, url);
}

export const api = {
  get: (url) => request("GET", url),
  post: (url, body = {}, options) => request("POST", url, body, options),
  put: (url, body = {}) => request("PUT", url, body),
  patch: (url, body = {}) => request("PATCH", url, body),
  delete: (url) => request("DELETE", url),
  uploadPdf: (url, file) => uploadPdf(url, file),
  uploadText: (url, text, type) => uploadText(url, text, type)
};
