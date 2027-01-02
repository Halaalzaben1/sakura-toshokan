// Sakura Toshokan - benchmark: borrow + return rounds done two ways
//   1) "direct":  the website talks straight to Firestore (Firebase SDK transaction)
//   2) "worker":  the website calls the Cloudflare Worker gateway, which talks to Firestore
// It signs in as a TEST user, so use a normal test account. Run it 1 or 2 times only (free daily limits).
//
// PowerShell, from the main project folder:
//   $env:BENCH_EMAIL = "user2.test@example.com"
//   $env:BENCH_PASSWORD = (Read-Host -Prompt "Password").Trim()
//   node tools\benchmark.mjs
// Optional: $env:ROUNDS = "20"   $env:BENCH_BOOK = "the-bfg"

import { mkdirSync, writeFileSync } from "node:fs";
import { initializeApp } from "firebase/app";
import { getAuth, signInWithEmailAndPassword } from "firebase/auth";
import { getFirestore, doc, getDoc, runTransaction, serverTimestamp, terminate } from "firebase/firestore";
import { firebaseConfig } from "../public/firebase-config.js";
import { GATEWAY_URL } from "../public/gateway-config.js";

const EMAIL = process.env.BENCH_EMAIL;
const PASSWORD = process.env.BENCH_PASSWORD;
const BOOK = process.env.BENCH_BOOK || "the-bfg";
const ROUNDS = Math.max(1, parseInt(process.env.ROUNDS || "20", 10));
const GAP_MS = 6600;   // the Worker allows 10 requests per user per minute, so the Worker part goes slowly on purpose

if (!EMAIL || !PASSWORD) {
  console.error("Set BENCH_EMAIL and BENCH_PASSWORD first (see the top of this file).");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const cred = await signInWithEmailAndPassword(auth, EMAIL, PASSWORD);
const uid = cred.user.uid;
const bookRef = doc(db, "books", BOOK);
const loanRef = doc(db, "loans", uid + "_" + BOOK);
console.log("Signed in as " + EMAIL + ". Book: " + BOOK + ". Rounds per way: " + ROUNDS + "\n");

// ---------- way 1: straight to Firestore (same transaction the website used on Wednesday) ----------
async function directBorrow() {
  await runTransaction(db, async (tx) => {
    const b = await tx.get(bookRef);
    if (!b.exists()) throw new Error("book " + BOOK + " does not exist");
    if (b.data().availableCopies < 1) throw new Error("no copies available");
    const l = await tx.get(loanRef);
    if (l.exists() && l.data().status === "active") throw new Error("already borrowed");
    tx.update(bookRef, { availableCopies: b.data().availableCopies - 1 });
    tx.set(loanRef, { userId: uid, bookId: BOOK, title: b.data().title, status: "active",
                      borrowedAt: serverTimestamp(), returnedAt: null });
  });
}
async function directReturn() {
  await runTransaction(db, async (tx) => {
    const b = await tx.get(bookRef);
    const l = await tx.get(loanRef);
    if (!l.exists() || l.data().status !== "active") throw new Error("not borrowed");
    tx.update(bookRef, { availableCopies: b.data().availableCopies + 1 });
    tx.update(loanRef, { status: "returned", returnedAt: serverTimestamp() });
  });
}

// ---------- way 2: through the Cloudflare Worker ----------
async function viaWorker(action) {
  for (let tries = 0; tries < 3; tries++) {
    const token = await auth.currentUser.getIdToken();
    const res = await fetch(GATEWAY_URL + "/" + action, {
      method: "POST",
      headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ bookId: BOOK })
    });
    if (res.status === 200) return;
    if (res.status === 429) { await sleep(((+res.headers.get("Retry-After")) || 10) * 1000 + 500); continue; }
    const text = await res.text();
    throw new Error(action + " -> " + res.status + " " + text);
  }
  throw new Error(action + " kept hitting the rate limit");
}

async function timed(fn) {
  const t0 = now();
  await fn();
  return now() - t0;
}

function stats(list) {
  const s = [...list].sort((a, b) => a - b);
  const sum = s.reduce((x, y) => x + y, 0);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, avg: sum / s.length, median: pick(0.5), p95: pick(0.95), min: s[0], max: s[s.length - 1] };
}
const f0 = (x) => Math.round(x).toString();

async function runWay(name, borrow, ret, paced) {
  console.log("Way: " + name + " (1 warm-up round, then " + ROUNDS + " measured rounds)");
  const borrows = [], returns = [];
  for (let i = 0; i <= ROUNDS; i++) {
    if (paced && i > 0) await sleep(GAP_MS);
    const b = await timed(borrow);
    if (paced) await sleep(GAP_MS);
    const r = await timed(ret);
    if (i > 0) { borrows.push(b); returns.push(r); }          // round 0 is the warm-up: not counted
    process.stdout.write(i === 0 ? "  warm-up done\n" : "  round " + i + "/" + ROUNDS + "  borrow " + f0(b) + " ms, return " + f0(r) + " ms\n");
  }
  return { name, borrow: stats(borrows), ret: stats(returns), both: stats(borrows.map((b, i) => b + returns[i])) };
}

// make sure we do not start while holding the book
const loan = await getDoc(loanRef);
if (loan.exists() && loan.data().status === "active") { console.log("You were holding the book, returning it first."); await directReturn(); }

const direct = await runWay("direct to Firestore", directBorrow, directReturn, false);
console.log("");
const viaGateway = await runWay("through the Cloudflare Worker", () => viaWorker("borrow"), () => viaWorker("return"), true);

// ---------- results ----------
const line = (r) => [r.name.padEnd(32), f0(r.borrow.avg).padStart(8), f0(r.ret.avg).padStart(8), f0(r.both.avg).padStart(10),
                     f0(r.both.median).padStart(9), f0(r.both.p95).padStart(8), f0(r.both.max).padStart(8)].join(" ");
const head = ["way".padEnd(32), "borrow".padStart(8), "return".padStart(8), "round avg".padStart(10),
              "round med".padStart(9), "p95".padStart(8), "slowest".padStart(8)].join(" ");
const out = [
  "Sakura Toshokan benchmark   " + new Date().toISOString(),
  "Book: " + BOOK + "   measured rounds per way: " + ROUNDS + "   (times in milliseconds; one round = borrow + return)",
  "",
  head, line(direct), line(viaGateway),
  "",
  "Extra time of the Worker per round: " + f0(viaGateway.both.avg - direct.both.avg) + " ms (" +
    (viaGateway.both.avg / direct.both.avg).toFixed(1) + "x)",
  "The Worker part waited " + (GAP_MS / 1000) + " s between calls on purpose (rate limit 10 requests per minute); that waiting is not counted above."
].join("\n");
console.log("\n" + out + "\n");
mkdirSync("docs", { recursive: true });
writeFileSync("docs/benchmark-results.txt", out + "\n");
console.log("Saved to docs\\benchmark-results.txt");

await terminate(db);
process.exit(0);
