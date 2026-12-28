// Login sessions, adapted from Nate's Kitchen (scripts/account-auth.js). There is no
// public sign-up: accounts come from an owner's invite (/join) or `npm run user:create`.
const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");
const { createRateLimiter } = require("./rate-limit");

const COOKIE_NAME = "hub_session";
const SESSION_DURATION_SECONDS = 30 * 24 * 60 * 60;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const DUMMY_PASSWORD_HASH = "$2b$12$AAJSLdCnW75kLyGWpJKKquGDuDzRKm45oJwy8oBCYKW4yWNVXfAMi";
const USERNAME_PATTERN = /^[a-z0-9_]{3,32}$/;
const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 128;

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    cookies.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return cookies;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// Pre-hash so bcrypt's 72-byte input limit never truncates a password.
function passwordDigest(password) {
  return crypto
    .createHash("sha256")
    .update("personal-hub:bcrypt-prehash:v1\0")
    .update(password, "utf8")
    .digest("hex");
}

function hashPassword(password, bcryptApi = bcrypt) {
  return bcryptApi.hash(passwordDigest(password), 12);
}

function validateCredentials(username, password) {
  if (!USERNAME_PATTERN.test(username)) {
    return "Username must be 3–32 lowercase letters, numbers or underscores.";
  }
  if (typeof password !== "string" ||
      password.length < MIN_PASSWORD_LENGTH ||
      password.length > MAX_PASSWORD_LENGTH) {
    return `Password must be ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters.`;
  }
  return null;
}

function constantTimeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length &&
    crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function publicUser(user) {
  return { username: user.username, timeZone: user.time_zone, role: user.role };
}

function createAuth({
  store,
  sessionSecret = process.env.SESSION_SECRET,
  now = Date.now,
  bcryptApi = bcrypt,
  maxAttempts = MAX_ATTEMPTS,
  windowMs = RATE_LIMIT_WINDOW_MS,
  secureCookies = process.env.NODE_ENV === "production"
}) {
  if (!store) throw new Error("A user store is required.");
  const configured = typeof sessionSecret === "string" &&
    Buffer.byteLength(sessionSecret) >= 32;
  const loginLimit = createRateLimiter({ max: maxAttempts, windowMs, now });

  function sign(token) {
    return crypto.createHmac("sha256", sessionSecret).update(token).digest("base64url");
  }

  function cookieHeader(token) {
    return [
      `${COOKIE_NAME}=${token ? `${token}.${sign(token)}` : ""}`,
      "Path=/",
      "HttpOnly",
      // Lax (not Strict) so following a link into the app from email or another site keeps
      // you logged in. Lax still withholds the cookie from cross-site POST/PUT/DELETE.
      "SameSite=Lax",
      `Max-Age=${token ? SESSION_DURATION_SECONDS : 0}`,
      ...(secureCookies ? ["Secure"] : [])
    ].join("; ");
  }

  function sessionToken(req) {
    const cookie = parseCookies(req.headers.cookie).get(COOKIE_NAME);
    if (!cookie || !configured) return null;
    const separator = cookie.lastIndexOf(".");
    if (separator < 1) return null;
    const token = cookie.slice(0, separator);
    return constantTimeEqual(cookie.slice(separator + 1), sign(token)) ? token : null;
  }

  function clientKey(req) {
    return req.ip || req.socket.remoteAddress || "unknown";
  }

  // A new session for userId: stores its hash and sets the cookie.
  async function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    await store.createSession({
      tokenHash: sha256(token),
      userId,
      expiresAt: new Date(now() + SESSION_DURATION_SECONDS * 1000)
    });
    res.setHeader("Set-Cookie", cookieHeader(token));
  }

  async function loadUser(req, _res, next) {
    req.user = null;
    const token = sessionToken(req);
    if (!token) return next();
    try {
      req.user = await store.getSession(sha256(token));
      return next();
    } catch (error) {
      return next(error);
    }
  }

  // For /api routes: JSON 401.
  function requireUser(req, res, next) {
    if (!req.user) return res.status(401).json({ error: "Log in to continue." });
    return next();
  }

  // For HTML pages: redirect to the login page, then back.
  function requireUserPage(req, res, next) {
    if (req.user) return next();
    const back = req.originalUrl && req.originalUrl !== "/"
      ? `?next=${encodeURIComponent(req.originalUrl)}`
      : "";
    return res.redirect(303, `/login${back}`);
  }

  async function login(req, res, next) {
    if (!configured) {
      return res.status(503).json({
        error: "Login is unavailable: set SESSION_SECRET to a private value of at least 32 characters."
      });
    }
    if (!loginLimit.take(clientKey(req))) {
      return res.status(429).json({ error: "Too many login attempts. Try again in 15 minutes." });
    }
    const username = typeof req.body?.username === "string"
      ? req.body.username.trim().toLowerCase()
      : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    try {
      const user = USERNAME_PATTERN.test(username)
        ? await store.findUserByUsername(username)
        : null;
      // Always run bcrypt so response time doesn't reveal whether the username exists.
      const matches = await bcryptApi.compare(
        passwordDigest(password),
        user?.password_hash || DUMMY_PASSWORD_HASH
      );
      if (!user || !matches) {
        return res.status(401).json({ error: "Wrong username or password." });
      }
      if (user.disabled_at) {
        return res.status(403).json({ error: "This account is disabled. Ask the hub's owner." });
      }
      loginLimit.reset(clientKey(req));
      await startSession(res, user.id);
      return res.json({ user: publicUser(user) });
    } catch (error) {
      return next(error);
    }
  }

  async function logout(req, res, next) {
    const token = sessionToken(req);
    try {
      if (token) await store.deleteSession(sha256(token));
    } catch (error) {
      return next(error);
    }
    res.setHeader("Set-Cookie", cookieHeader(""));
    return res.status(204).end();
  }

  // For owner-only routes (Admin): 404, so the routes don't advertise themselves.
  function requireOwner(req, res, next) {
    if (req.user?.role !== "owner") return res.status(404).json({ error: "Not found." });
    return next();
  }

  // SHA-256 of this request's session token (to keep this device logged in), or null.
  function currentTokenHash(req) {
    const token = sessionToken(req);
    return token ? sha256(token) : null;
  }

  return { configured, clientKey, currentTokenHash, loadUser, requireUser, requireUserPage, requireOwner, login, logout, startSession, clearCookie: (res) => res.setHeader("Set-Cookie", cookieHeader("")) };
}

module.exports = {
  COOKIE_NAME,
  USERNAME_PATTERN,
  sha256,
  createAuth,
  hashPassword,
  passwordDigest,
  publicUser,
  validateCredentials
};
