// Sakura Toshokan gateway: a Cloudflare Worker that sits in front of borrow and return.
//
// What it does for every request:
//   1. CORS: only the Sakura website may call it from a browser.
//   2. Checks the Firebase login token (a signed JWT) - no valid login, no service (401).
//   3. Validates the request body (400 if it is not exactly {"bookId": "<id>"}).
//   4. Rate limit: at most 10 borrow/return requests per user per minute (429).
//   5. Does the borrow/return in Firestore using the USER's own token, so the Firestore
//      security rules still decide what is allowed. The Worker never uses an admin key.
//   6. Logs every request (Cloudflare logs + a short list the admin page can read).
//
// Honest limit: someone who talks to Firestore directly can skip this Worker. The Firestore
// rules are the hard enforcement; the Worker adds throttling, input checks and logging.

const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const LIMIT = 10;          // requests per user ...
const WINDOW_SECONDS = 60; // ... per minute
const MAX_BODY_BYTES = 200;
const BOOK_ID = /^[A-Za-z0-9_-]{1,100}$/;   // Firestore ids made by the site: letters, digits, - and _

// ---------- small helpers ----------
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64urlToJson = (s) => JSON.parse(dec.decode(b64urlToBytes(s)));

function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const h = { "Vary": "Origin" };
  if (origin && allowedOrigins(env).includes(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    h["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    h["Access-Control-Max-Age"] = "600";
  }
  return h;
}

function json(request, env, status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request, env), ...extra }
  });
}

// ---------- Firebase login token check ----------
let jwksCache = { keys: null, until: 0 };

async function getJwks() {
  const now = Date.now();
  if (jwksCache.keys && jwksCache.until > now) return jwksCache.keys;
  const res = await fetch(JWKS_URL, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!res.ok) throw new Error("jwks-unavailable");
  const body = await res.json();
  jwksCache = { keys: body.keys || [], until: now + 3600 * 1000 };
  return jwksCache.keys;
}

async function verifyFirebaseToken(token, projectId) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed");
  const header = b64urlToJson(parts[0]);
  const payload = b64urlToJson(parts[1]);
  if (header.alg !== "RS256" || !header.kid) throw new Error("bad-header");
  const jwk = (await getJwks()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("unknown-key");
  const key = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!ok) throw new Error("bad-signature");
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp <= now) throw new Error("expired");
  if (payload.iat > now + 300) throw new Error("issued-in-future");
  if (payload.aud !== projectId) throw new Error("wrong-audience");
  if (payload.iss !== "https://securetoken.google.com/" + projectId) throw new Error("wrong-issuer");
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("no-subject");
  return payload;
}

// ---------- rate limit (KV) ----------
// KV is not atomic, so this is an approximate limiter. It is fine for a demo and for
// stopping floods; a production system would use Durable Objects or the Rate Limiting API.
async function rateLimit(env, uid) {
  if (!env.RATE_LIMIT) return { ok: true, left: null };
  const nowSec = Math.floor(Date.now() / 1000);
  const win = Math.floor(nowSec / WINDOW_SECONDS);
  const key = "rl:" + uid + ":" + win;
  try {
    const used = parseInt((await env.RATE_LIMIT.get(key)) || "0", 10);
    if (used >= LIMIT) return { ok: false, retryAfter: (win + 1) * WINDOW_SECONDS - nowSec };
    await env.RATE_LIMIT.put(key, String(used + 1), { expirationTtl: 120 });
    return { ok: true, left: LIMIT - used - 1 };
  } catch (e) {
    return { ok: true, left: null };   // if KV is unavailable, do not lock everyone out
  }
}

// ---------- logging ----------
async function logEvent(env, ev) {
  const line = { t: new Date().toISOString(), ...ev };
  console.log(JSON.stringify(line));                      // Cloudflare dashboard / wrangler tail
  if (!env.RATE_LIMIT) return;
  try {                                                   // short list for the admin page
    const rev = String(9999999999999 - Date.now()).padStart(13, "0");
    await env.RATE_LIMIT.put("evt:" + rev + ":" + Math.random().toString(36).slice(2, 6), "",
      { metadata: line, expirationTtl: 3600 });
  } catch (e) { /* logging must never break a request */ }
}

// ---------- Firestore (REST, with the user's own token) ----------
class FsError extends Error {
  constructor(status, message, detail = "") { super(message); this.status = status; this.detail = detail; }
}

function fsApi(env, token) {
  const project = env.FIREBASE_PROJECT_ID;
  const root = "projects/" + project + "/databases/(default)/documents";
  const base = "https://firestore.googleapis.com/v1/" + root;
  async function call(path, init = {}) {
    const res = await fetch(base + path, {
      ...init,
      headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" }
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* not json */ }
    return { status: res.status, data };
  }
  return { root, call };
}

const intOf = (f) => parseInt(f && f.integerValue !== undefined ? f.integerValue : "0", 10);
const strOf = (f) => (f && f.stringValue) || "";

function mapFsFailure(status, data, step) {
  const msg = data && data.error && data.error.message ? data.error.message : "";
  const detail = (step + ": " + status + (msg ? " " + msg : "")).slice(0, 160);   // for the logs and the admin page
  if (status === 403) return new FsError(403, "Not allowed by the security rules", detail);
  if (status === 401) return new FsError(401, "Login expired. Please log in again", detail);
  if (status === 404) return new FsError(404, "That book no longer exists", detail);
  if (status === 429) return new FsError(503, "The database is busy. Try again in a moment", detail);
  return new FsError(502, "Database error " + status + (msg ? ": " + msg.slice(0, 120) : ""), detail);
}

// Borrow / return without a Firestore "transaction" call (a user's login token may not start one over REST).
// Instead: read the book and the loan, then save both changes in ONE commit that only succeeds if neither
// document has changed since we read it (an "updateTime" precondition). If someone else got there first,
// the commit is refused and we read again. The effect is the same as a transaction: no lost updates.
async function runTransfer(env, token, uid, bookId, action) {
  const { root, call } = fsApi(env, token);
  const bookPath = "/books/" + bookId;
  const loanId = uid + "_" + bookId;
  const loanPath = "/loans/" + loanId;

  let rereadAfterDenied = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const bookRes = await call(bookPath);
    if (bookRes.status === 404) throw new FsError(404, "That book no longer exists");
    if (bookRes.status !== 200) throw mapFsFailure(bookRes.status, bookRes.data, "read book");
    const bookFields = bookRes.data.fields || {};
    const available = intOf(bookFields.availableCopies);
    const title = strOf(bookFields.title);

    const loanRes = await call(loanPath);
    if (loanRes.status !== 200 && loanRes.status !== 404) throw mapFsFailure(loanRes.status, loanRes.data, "read loan");
    const loanExists = loanRes.status === 200;
    const loanStatus = loanExists ? strOf((loanRes.data.fields || {}).status) : "";

    const bookName = root + bookPath;
    const loanName = root + loanPath;
    const bookPrecondition = { updateTime: bookRes.data.updateTime };
    let writes;
    let newAvailable;

    if (action === "borrow") {
      if (available < 1) throw new FsError(409, "Sorry, no copies are available right now");
      if (loanStatus === "active") throw new FsError(409, "You already have this book");
      newAvailable = available - 1;
      const bookWrite = {
        update: { name: bookName, fields: { availableCopies: { integerValue: String(newAvailable) } } },
        updateMask: { fieldPaths: ["availableCopies"] },
        currentDocument: bookPrecondition
      };
      const loanWrite = loanExists
        ? {   // borrowing the same book again
            update: { name: loanName, fields: {
              status: { stringValue: "active" }, returnedAt: { nullValue: null }, title: { stringValue: title } } },
            updateMask: { fieldPaths: ["status", "returnedAt", "title"] },
            updateTransforms: [{ fieldPath: "borrowedAt", setToServerValue: "REQUEST_TIME" }],
            currentDocument: { updateTime: loanRes.data.updateTime }
          }
        : {   // first time
            update: { name: loanName, fields: {
              userId: { stringValue: uid }, bookId: { stringValue: bookId }, title: { stringValue: title },
              status: { stringValue: "active" }, returnedAt: { nullValue: null } } },
            updateTransforms: [{ fieldPath: "borrowedAt", setToServerValue: "REQUEST_TIME" }],
            currentDocument: { exists: false }
          };
      writes = [bookWrite, loanWrite];
    } else {
      if (!loanExists || loanStatus !== "active") throw new FsError(409, "You do not have this book");
      newAvailable = available + 1;
      writes = [
        {
          update: { name: bookName, fields: { availableCopies: { integerValue: String(newAvailable) } } },
          updateMask: { fieldPaths: ["availableCopies"] },
          currentDocument: bookPrecondition
        },
        {
          update: { name: loanName, fields: { status: { stringValue: "returned" } } },
          updateMask: { fieldPaths: ["status"] },
          updateTransforms: [{ fieldPath: "returnedAt", setToServerValue: "REQUEST_TIME" }],
          currentDocument: { updateTime: loanRes.data.updateTime }
        }
      ];
    }

    const commit = await call(":commit", { method: "POST", body: JSON.stringify({ writes }) });
    if (commit.status === 200) return { availableCopies: newAvailable, title };
    const code = commit.data && commit.data.error && commit.data.error.status;
    const changedMeanwhile = commit.status === 409 || code === "FAILED_PRECONDITION" || code === "ABORTED" || code === "ALREADY_EXISTS";
    if (changedMeanwhile && attempt < 2) continue;   // someone else changed it first: read again
    // The rules look at the book as it is NOW. If someone else just took the last copy, our stale save is
    // refused with 403 before the precondition is even checked. Read once more: if the book changed, the
    // person gets the honest answer (no copies), and if nothing changed the 403 is real and is reported.
    const deniedMaybeRace = commit.status === 403 || code === "PERMISSION_DENIED";
    if (deniedMaybeRace && !rereadAfterDenied && attempt < 2) { rereadAfterDenied = true; continue; }
    throw mapFsFailure(commit.status, commit.data, "save " + action);
  }
  throw new FsError(409, "The book was busy. Please try again");
}

// ---------- the Worker ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    if (path === "/health" && request.method === "GET") {
      return json(request, env, 200, { ok: true, service: "sakura-gateway" });
    }

    // Browsers from other websites are refused (curl and tools have no Origin header).
    const origin = request.headers.get("Origin");
    if (origin && !allowedOrigins(env).includes(origin)) {
      return json(request, env, 403, { error: "This website is not allowed to use the gateway" });
    }

    const known = (path === "/borrow" || path === "/return") ? "POST" : (path === "/activity" ? "GET" : null);
    if (!known) return json(request, env, 404, { error: "Not found" });
    if (request.method !== known) {
      return json(request, env, 405, { error: "Method not allowed" }, { "Allow": known });
    }

    // 1. who is calling?
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    let user;
    try {
      if (!token) throw new Error("no-token");
      user = await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID);
    } catch (e) {
      await logEvent(env, { action: path.slice(1), status: 401, reason: "login check failed" });
      return json(request, env, 401, { error: "Please log in first" });
    }
    const who = user.sub.slice(0, 8);

    // admin activity feed
    if (path === "/activity") {
      if (user.admin !== true) {
        await logEvent(env, { action: "activity", user: who, status: 403, reason: "not admin" });
        return json(request, env, 403, { error: "Admins only" });
      }
      let events = [];
      if (env.RATE_LIMIT) {
        try {
          const list = await env.RATE_LIMIT.list({ prefix: "evt:", limit: 25 });
          events = list.keys.map((k) => k.metadata).filter(Boolean);
        } catch (e) { /* empty list */ }
      }
      return json(request, env, 200, { events, limit: LIMIT, windowSeconds: WINDOW_SECONDS });
    }

    const action = path.slice(1); // borrow or return

    // 2. is the request well formed?
    const ct = request.headers.get("Content-Type") || "";
    let bookId = null;
    let problem = "";
    if (!ct.includes("application/json")) problem = "Content-Type must be application/json";
    else {
      const raw = await request.text();
      if (raw.length > MAX_BODY_BYTES) problem = "Request body is too large";
      else {
        try {
          const body = JSON.parse(raw);
          const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
          if (keys.length !== 1 || keys[0] !== "bookId") problem = "Body must be exactly {\"bookId\": \"...\"}";
          else if (typeof body.bookId !== "string" || !BOOK_ID.test(body.bookId)) problem = "bookId is not valid";
          else bookId = body.bookId;
        } catch (e) { problem = "Body is not valid JSON"; }
      }
    }
    if (problem) {
      await logEvent(env, { action, user: who, status: 400, reason: problem });
      return json(request, env, 400, { error: problem });
    }

    // 3. too many requests?
    const rl = await rateLimit(env, user.sub);
    if (!rl.ok) {
      await logEvent(env, { action, user: who, bookId, status: 429, reason: "rate limit" });
      return json(request, env, 429, { error: "Too many requests. Try again in " + rl.retryAfter + " seconds" },
        { "Retry-After": String(rl.retryAfter) });
    }

    // 4. do it
    try {
      const out = await runTransfer(env, token, user.sub, bookId, action);
      await logEvent(env, { action, user: who, bookId, status: 200, reason: "ok" });
      return json(request, env, 200, { ok: true, action, bookId, title: out.title,
        availableCopies: out.availableCopies, requestsLeft: rl.left });
    } catch (e) {
      const status = e instanceof FsError ? e.status : 502;
      const message = e instanceof FsError ? e.message : "Gateway error";
      const detail = e instanceof FsError ? e.detail : String(e && e.message || e).slice(0, 160);
      await logEvent(env, { action, user: who, bookId, status, reason: detail || message });
      return json(request, env, status, { error: message, detail });
    }
  }
};
