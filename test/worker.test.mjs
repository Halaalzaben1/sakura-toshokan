// Local test of the gateway logic with a fake Google key server and a fake Firestore.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../gateway/src/index.js";

const PROJECT = "sakura-toshokan";
const ORIGIN = "https://sakura-toshokan.web.app";
let keyPair, jwk, kv, db, nextTx;

const b64u = (buf) => Buffer.from(buf).toString("base64url");
async function makeToken(claims = {}, opts = {}) {
  const header = { alg: "RS256", kid: "k1", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: "https://securetoken.google.com/" + PROJECT, aud: PROJECT, sub: "user1234abcd",
    iat: now - 10, exp: now + 3600, ...claims };
  const h = b64u(JSON.stringify(header)), p = b64u(JSON.stringify(payload));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.key || keyPair.privateKey, new TextEncoder().encode(h + "." + p));
  return h + "." + p + "." + b64u(sig);
}

function fakeKV() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? m.get(k).v : null; },
    async put(k, v, o = {}) { m.set(k, { v, meta: o.metadata }); },
    async list({ prefix, limit }) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit)
        .map((name) => ({ name, metadata: m.get(name).meta }));
      return { keys };
    }
  };
}

const env = () => ({ FIREBASE_PROJECT_ID: PROJECT, ALLOWED_ORIGINS: ORIGIN + ",http://localhost:5000", RATE_LIMIT: kv });

before(async () => {
  keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  jwk = { ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  // fake Google keys + fake Firestore REST
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.includes("securetoken@system")) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    if (!url.startsWith("https://firestore.googleapis.com/v1/")) return new Response("no", { status: 500 });
    const auth = init.headers && init.headers.Authorization;
    if (db.denyAll) return new Response(JSON.stringify({ error: { message: "PERMISSION_DENIED" } }), { status: 403 });
    const rest = url.split("/documents")[1];
    if (rest.startsWith(":beginTransaction")) return new Response(JSON.stringify({ error: { message: "Missing or insufficient permissions." } }), { status: 403 });  // like the real thing
    if (rest.startsWith(":commit")) {
      const body = JSON.parse(init.body);
      db.commits.push(body);
      if (db.abortOnce) { db.abortOnce = false; return new Response(JSON.stringify({ error: { status: "ABORTED" } }), { status: 409 }); }
      if (db.changeBeforeCommit) { const f = db.changeBeforeCommit; db.changeBeforeCommit = null; f(); }
      if (db.rulesDenyAlways) return new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED", message: "Missing or insufficient permissions." } }), { status: 403 });
      if (db.rulesDenyCommit) { const f = db.rulesDenyCommit; db.rulesDenyCommit = null; if (f !== true) f(); return new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED", message: "Missing or insufficient permissions." } }), { status: 403 }); }
      // check every precondition first, then apply all writes (all or nothing)
      for (const w of body.writes) {
        const id = w.update.name.split("/documents/")[1];
        const cur = db.docs[id];
        const pre = w.currentDocument || {};
        if (pre.exists === true && !cur) return new Response("{}", { status: 404 });
        if (pre.exists === false && cur) return new Response(JSON.stringify({ error: { status: "ALREADY_EXISTS" } }), { status: 409 });
        if (pre.updateTime && (!cur || db.times[id] !== pre.updateTime)) return new Response(JSON.stringify({ error: { status: "FAILED_PRECONDITION" } }), { status: 400 });
      }
      for (const w of body.writes) {
        const id = w.update.name.split("/documents/")[1];
        const fields = { ...(db.docs[id] || {}) };
        for (const [k, v] of Object.entries(w.update.fields)) fields[k] = v;
        for (const t of w.updateTransforms || []) fields[t.fieldPath] = { timestampValue: "2026-01-01T00:00:00Z" };
        db.docs[id] = fields;
        db.times[id] = "t" + (++db.clock);
      }
      return new Response("{}", { status: 200 });
    }
    const id = decodeURIComponent(rest.slice(1).split("?")[0]);
    db.reads.push({ id, auth });
    if (!db.docs[id]) return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404 });
    return new Response(JSON.stringify({ name: id, fields: db.docs[id], updateTime: db.times[id] }), { status: 200 });
  };
});

beforeEach(() => {
  kv = fakeKV(); nextTx = 0;
  db = { docs: { "books/b1": { title: { stringValue: "Kappa" }, availableCopies: { integerValue: "2" }, totalCopies: { integerValue: "2" } },
                 "books/b0": { title: { stringValue: "Empty" }, availableCopies: { integerValue: "0" }, totalCopies: { integerValue: "1" } } },
         commits: [], reads: [], times: { "books/b1": "t1", "books/b0": "t2" }, clock: 2 };
});

async function call(method, path, { token, body, headers = {}, raw } = {}) {
  const h = { Origin: ORIGIN, ...headers };
  if (token) h.Authorization = "Bearer " + token;
  if (body !== undefined || raw !== undefined) h["Content-Type"] = h["Content-Type"] || "application/json";
  const res = await worker.fetch(new Request("https://gw.example" + path, {
    method, headers: h, body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined) }), env());
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

test("health and CORS preflight", async () => {
  assert.equal((await call("GET", "/health")).status, 200);
  const r = await worker.fetch(new Request("https://gw.example/borrow", { method: "OPTIONS", headers: { Origin: ORIGIN } }), env());
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN);
});

test("other websites are refused", async () => {
  const r = await call("POST", "/borrow", { token: await makeToken(), body: { bookId: "b1" }, headers: { Origin: "https://evil.example" } });
  assert.equal(r.status, 403);
});

test("no token, garbage token, wrong key, expired, wrong project -> 401", async () => {
  const other = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  for (const token of [undefined, "abc.def.ghi", await makeToken({}, { key: other.privateKey }),
      await makeToken({ exp: Math.floor(Date.now() / 1000) - 5 }), await makeToken({ aud: "other-project" }),
      await makeToken({ iss: "https://securetoken.google.com/other" })]) {
    assert.equal((await call("POST", "/borrow", { token, body: { bookId: "b1" } })).status, 401);
  }
});

test("invalid bodies -> 400", async () => {
  const token = await makeToken();
  for (const body of [{}, { bookId: 5 }, { bookId: "../x" }, { bookId: "a b" }, { bookId: "a/b" }, { bookId: ".." }, { bookId: "b1", extra: 1 }, [], "x"]) {
    assert.equal((await call("POST", "/borrow", { token, body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await call("POST", "/borrow", { token, raw: "{not json" })).status, 400);
  assert.equal((await call("POST", "/borrow", { token, body: { bookId: "b1" }, headers: { "Content-Type": "text/plain" } })).status, 400);
  assert.equal((await call("POST", "/borrow", { token, raw: JSON.stringify({ bookId: "a".repeat(300) }) })).status, 400);
  assert.equal((await call("POST", "/borrow", { token, raw: JSON.stringify({ bookId: "a".repeat(150) }) })).status, 400);
  assert.equal(db.commits.length, 0);
});

test("wrong method and unknown path", async () => {
  const token = await makeToken();
  assert.equal((await call("GET", "/borrow", { token })).status, 405);
  assert.equal((await call("POST", "/nothing", { token, body: { bookId: "b1" } })).status, 404);
});

test("borrow then return works, uses the user's own token, and writes what the rules expect", async () => {
  const token = await makeToken();
  const b = await call("POST", "/borrow", { token, body: { bookId: "b1" } });
  assert.equal(b.status, 200);
  assert.equal(b.body.availableCopies, 1);
  assert.equal(db.docs["loans/user1234abcd_b1"].status.stringValue, "active");
  assert.equal(db.docs["books/b1"].availableCopies.integerValue, "1");
  const w = db.commits[0].writes;
  assert.equal(w[1].currentDocument.exists, false);
  assert.equal(w[1].updateTransforms[0].fieldPath, "borrowedAt");
  assert.ok(db.reads.every((r) => r.auth === "Bearer " + token));
  assert.equal((await call("POST", "/borrow", { token, body: { bookId: "b1" } })).status, 409); // already have it
  const r = await call("POST", "/return", { token, body: { bookId: "b1" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.availableCopies, 2);
  assert.equal(db.docs["loans/user1234abcd_b1"].status.stringValue, "returned");
  assert.equal((await call("POST", "/return", { token, body: { bookId: "b1" } })).status, 409);   // not borrowed
  const again = await call("POST", "/borrow", { token, body: { bookId: "b1" } });                // borrow again after return
  assert.equal(again.status, 200);
  assert.deepEqual(db.commits.at(-1).writes[1].updateMask.fieldPaths, ["status", "returnedAt", "title"]);
});

test("no copies -> 409, missing book -> 404, database refusal -> 403", async () => {
  const token = await makeToken();
  assert.equal((await call("POST", "/borrow", { token, body: { bookId: "b0" } })).status, 409);
  assert.equal((await call("POST", "/borrow", { token, body: { bookId: "nope" } })).status, 404);
  db.denyAll = true;
  const r = await call("POST", "/borrow", { token, body: { bookId: "b1" } });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /security rules/);
});

test("books made by the sample button have ids with hyphens and still work", async () => {
  db.docs["books/the-bfg"] = { title: { stringValue: "The BFG" }, availableCopies: { integerValue: "3" }, totalCopies: { integerValue: "3" } };
  const token = await makeToken();
  const b = await call("POST", "/borrow", { token, body: { bookId: "the-bfg" } });
  assert.equal(b.status, 200);
  assert.equal(db.docs["loans/user1234abcd_the-bfg"].status.stringValue, "active");
  assert.equal((await call("POST", "/return", { token, body: { bookId: "the-bfg" } })).status, 200);
});

test("a refusal from Firestore says which step failed", async () => {
  db.denyAll = true;
  const r = await call("POST", "/borrow", { token: await makeToken(), body: { bookId: "b1" } });
  assert.equal(r.status, 403);
  assert.match(r.body.detail, /read book: 403/);
});

test("a busy transaction is retried", async () => {
  const token = await makeToken();
  db.abortOnce = true;
  assert.equal((await call("POST", "/borrow", { token, body: { bookId: "b1" } })).status, 200);
  assert.equal(db.commits.length, 2);
});

test("if someone else changes the book between our read and our save, we read again and stay correct", async () => {
  const token = await makeToken();
  db.changeBeforeCommit = () => {            // another reader takes one copy at exactly the wrong moment
    db.docs["books/b1"].availableCopies = { integerValue: "1" };
    db.times["books/b1"] = "t99";
  };
  const r = await call("POST", "/borrow", { token, body: { bookId: "b1" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.availableCopies, 0);                      // 1 left after the other person, minus ours
  assert.equal(db.docs["books/b1"].availableCopies.integerValue, "0");
  assert.equal(db.commits.length, 2);                           // first commit refused, second accepted
});

test("last copy race: the second person is told there is no copy", async () => {
  db.docs["books/b1"].availableCopies = { integerValue: "1" };
  const token = await makeToken();
  db.changeBeforeCommit = () => {            // someone else takes the last copy first
    db.docs["books/b1"].availableCopies = { integerValue: "0" };
    db.times["books/b1"] = "t99";
  };
  const r = await call("POST", "/borrow", { token, body: { bookId: "b1" } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /no copies/);
  assert.equal(db.docs["loans/user1234abcd_b1"], undefined);    // no loan was created
});

test("flood: 10 get through, the rest get 429 with Retry-After", async () => {
  const token = await makeToken();
  const codes = [];
  for (let i = 0; i < 14; i++) {
    const r = await call("POST", i % 2 ? "/return" : "/borrow", { token, body: { bookId: "b1" } });
    codes.push(r.status);
    if (r.status === 429) assert.ok(r.headers.get("Retry-After"));
  }
  assert.deepEqual(codes, [200,200,200,200,200,200,200,200,200,200,429,429,429,429]);
  // another user is not affected
  const other = await makeToken({ sub: "otheruser9999" });
  assert.equal((await call("POST", "/borrow", { token: other, body: { bookId: "b1" } })).status, 200);
});

test("activity feed is admin only and shows blocked requests", async () => {
  const user = await makeToken();
  assert.equal((await call("POST", "/borrow", { token: user, body: {} })).status, 400);
  assert.equal((await call("GET", "/activity", { token: user })).status, 403);
  const admin = await makeToken({ sub: "adminuser0001", admin: true });
  const r = await call("GET", "/activity", { token: admin });
  assert.equal(r.status, 200);
  assert.ok(r.body.events.some((e) => e.status === 400));
  assert.ok(r.body.events.some((e) => e.status === 403));
  assert.equal((await call("GET", "/activity", {})).status, 401);
});

test("if KV is broken the gateway still works", async () => {
  kv = { async get() { throw new Error("kv down"); }, async put() { throw new Error("kv down"); }, async list() { throw new Error("kv down"); } };
  assert.equal((await call("POST", "/borrow", { token: await makeToken(), body: { bookId: "b1" } })).status, 200);
});

test("real race: the rules refuse the loser's stale save (403), the loser is told there is no copy", async () => {
  db.docs["books/b1"].availableCopies = { integerValue: "1" };
  const token = await makeToken();
  db.rulesDenyCommit = () => {               // the winner took the last copy; our stale write now breaks the rules
    db.docs["books/b1"].availableCopies = { integerValue: "0" };
    db.times["books/b1"] = "t99";
  };
  const r = await call("POST", "/borrow", { token, body: { bookId: "b1" } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /no copies/);
  assert.equal(db.docs["loans/user1234abcd_b1"], undefined);
});

test("a real refusal by the rules (nothing changed) is still reported as 403, after one more look", async () => {
  const token = await makeToken();
  db.rulesDenyAlways = true;
  const r = await call("POST", "/borrow", { token, body: { bookId: "b1" } });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /security rules/);
  assert.equal(db.commits.length, 2);                           // one try plus one more look, then it stops
});
