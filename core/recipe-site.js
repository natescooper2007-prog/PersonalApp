// Client for the recipe website (Nate's Kitchen). Grocery routes use the
// personal API key (Authorization: Bearer, grocery:write scope); recipe routes
// are public. The key stays server-side and is never logged or returned.

const TIMEOUT_MS = 20000;
const RECIPE_CACHE_MS = 10 * 60 * 1000;

const MESSAGES = {
  not_configured: "The recipe site isn't connected. Save its address and API key in Settings → Connections.",
  key_invalid: "Recipe site key invalid or revoked. Create a new key (read and write) on the site's API keys page and save it in Settings → Connections.",
  scope: "The recipe site key is read-only. Create a read-and-write key on the site's API keys page and save it in Settings → Connections.",
  unavailable: "The recipe site is unavailable right now. Try again in a moment."
};

class RecipeSiteError extends Error {
  constructor(code, { status, message } = {}) {
    super(message || MESSAGES[code] || "The recipe site request failed.");
    this.code = code;
    // not_configured: 503; bad input or a missing item: the site's own 400/404; otherwise 502.
    this.status = status || (code === "not_configured" ? 503 : 502);
  }
}

function safeSiteMessage(value) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 300)
    : "";
}

function createRecipeSiteClient({
  baseUrl,
  apiKey,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = TIMEOUT_MS
} = {}) {
  let origin = null;
  try {
    const url = baseUrl ? new URL(baseUrl) : null;
    if (url && (url.protocol === "https:" || url.protocol === "http:")) origin = url.origin;
  } catch {
    origin = null;
  }
  const configured = Boolean(origin && apiKey);
  let recipeCache = null;

  async function request(method, path, { body, auth = true } = {}) {
    if (!configured) throw new RecipeSiteError("not_configured");
    let response;
    try {
      response = await fetchImpl(`${origin}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          ...(auth && { Authorization: `Bearer ${apiKey}` }),
          ...(body !== undefined && { "Content-Type": "application/json" })
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new RecipeSiteError("unavailable");
    }
    if (response.status === 204) return null;
    const data = await response.json().catch(() => null);
    if (response.ok) return data;
    const siteMessage = safeSiteMessage(data?.error);
    if (response.status === 401) throw new RecipeSiteError("key_invalid");
    if (response.status === 403) {
      throw new RecipeSiteError(/scope/i.test(siteMessage) ? "scope" : "key_invalid");
    }
    if (response.status === 400 || response.status === 404 || response.status === 409) {
      throw new RecipeSiteError("rejected", {
        status: response.status,
        message: siteMessage || (response.status === 404 ? "That item is no longer on the list." : "The recipe site rejected the change.")
      });
    }
    if (response.status === 429) throw new RecipeSiteError("unavailable", { message: "The recipe site is rate limiting requests. Try again in a minute." });
    throw new RecipeSiteError("unavailable");
  }

  const itemPath = (id) => {
    const text = String(id);
    if (!/^[1-9]\d{0,15}$/.test(text)) throw new RecipeSiteError("rejected", { status: 400, message: "Item ID is invalid." });
    return `/api/v1/grocery-list/items/${text}`;
  };

  async function listRecipes({ fresh = false } = {}) {
    if (!fresh && recipeCache && recipeCache.expiresAt > now()) return recipeCache.recipes;
    const data = await request("GET", "/api/recipes", { auth: false });
    const raw = Array.isArray(data) ? data : Array.isArray(data?.recipes) ? data.recipes : [];
    const recipes = raw
      .filter((recipe) => recipe && typeof recipe.id === "string" && typeof recipe.title === "string")
      .map((recipe) => ({
        id: recipe.id,
        title: recipe.title.slice(0, 200),
        tags: Array.isArray(recipe.tags) ? recipe.tags.filter((tag) => typeof tag === "string").slice(0, 10) : []
      }));
    recipeCache = { recipes, expiresAt: now() + RECIPE_CACHE_MS };
    return recipes;
  }

  return {
    configured,
    recipeUrl: (id) => (origin ? `${origin}/recipe.html?id=${encodeURIComponent(id)}` : null),
    async listGrocery() {
      const data = await request("GET", "/api/v1/grocery-list");
      return Array.isArray(data?.items) ? data.items : [];
    },
    addGroceryItem: (item) => request("POST", "/api/v1/grocery-list/items", { body: item }),
    updateGroceryItem: async (id, changes) => request("PATCH", itemPath(id), { body: changes }),
    deleteGroceryItem: async (id) => request("DELETE", itemPath(id)),
    listRecipes,
    // One recipe (public route): { title, servings ("4" or null), ingredients: [{ name, items }] }.
    async getRecipe(id) {
      if (typeof id !== "string" || !id || id.length > 200) throw new RecipeSiteError("rejected", { status: 400, message: "Recipe ID is invalid." });
      return request("GET", `/api/recipes/${encodeURIComponent(id)}`, { auth: false });
    },
    // The site scales the recipe to servings and merges duplicates into the list (grocery:write).
    // Answers { added }.
    addRecipeToGrocery: ({ recipeId, servings }) => request("POST", "/api/v1/grocery-list/recipes", {
      body: { recipeId, ...(servings ? { servings } : {}) }
    }),
    async findRecipe(id) {
      return (await listRecipes()).find((recipe) => recipe.id === id) ||
        (await listRecipes({ fresh: true })).find((recipe) => recipe.id === id) || null;
    }
  };
}

module.exports = { MESSAGES, RecipeSiteError, createRecipeSiteClient };
