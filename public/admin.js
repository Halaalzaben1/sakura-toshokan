// Sakura Toshokan - admin page: live borrowing list, gateway activity, gateway tests.
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
  getFirestore, collection, query, orderBy, limit, onSnapshot, doc, getDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { GATEWAY_URL } from "./gateway-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const $ = (id) => document.getElementById(id);
const base = () => GATEWAY_URL.replace(/\/+$/, "");

let started = false;
let books = [];

function cell(tr, text, cls) {
  const td = document.createElement("td");
  td.textContent = text;
  if (cls) td.className = cls;
  tr.append(td);
}
const fmt = (ts) => (ts && ts.toDate ? ts.toDate().toLocaleString() : "...");
const codeClass = (n) => "code " + (n === 200 ? "ok" : "bad");

// ----- who is here? -----
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    $("gate-msg").textContent = "You are not logged in. Log in on the main page as the admin, then open this page again.";
    $("admin").hidden = true;
    return;
  }
  const token = await user.getIdTokenResult(true);
  $("who").textContent = user.email;
  if (token.claims.admin !== true) {
    $("gate-msg").textContent = "This page is for admins only.";
    $("admin").hidden = true;
    return;
  }
  $("gate").hidden = true;
  $("admin").hidden = false;
  if (!started) { started = true; startLoans(); startBooks(); pollActivity(); }
});

// ----- live borrowing (admins may read every loan) -----
function startLoans() {
  const q = query(collection(db, "loans"), orderBy("borrowedAt", "desc"), limit(40));
  onSnapshot(q, (snap) => {
    const body = $("loans");
    body.replaceChildren();
    if (snap.empty) {
      const tr = document.createElement("tr");
      cell(tr, "No borrowing yet.");
      body.append(tr);
    }
    for (const d of snap.docs) {
      const l = d.data();
      const tr = document.createElement("tr");
      cell(tr, l.title);
      cell(tr, String(l.userId).slice(0, 8));
      cell(tr, l.status === "active" ? "Not returned yet" : "Returned", l.status === "active" ? "code bad" : "code ok");
      cell(tr, fmt(l.borrowedAt));
      cell(tr, l.returnedAt ? fmt(l.returnedAt) : "");
      body.append(tr);
    }
  }, (err) => { $("gate-msg").hidden = false; $("gate-msg").textContent = "Could not read loans: " + err.code; });
}

function startBooks() {
  onSnapshot(query(collection(db, "books"), orderBy("title")), (snap) => {
    books = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const sel = $("test-book");
    const keep = sel.value;
    sel.replaceChildren();
    for (const b of books) {
      const o = document.createElement("option");
      o.value = b.id;
      o.textContent = b.title + " (" + b.availableCopies + " available)";
      sel.append(o);
    }
    if (keep) sel.value = keep;
  });
}

// ----- gateway activity -----
async function pollActivity() {
  try {
    const token = await auth.currentUser.getIdToken();
    const res = await fetch(base() + "/activity", { headers: { "Authorization": "Bearer " + token } });
    const data = await res.json();
    const body = $("activity");
    body.replaceChildren();
    if (!res.ok) throw new Error(data.error || res.status);
    if (!data.events.length) {
      const tr = document.createElement("tr");
      cell(tr, "No requests yet.");
      body.append(tr);
    }
    for (const e of data.events) {
      const tr = document.createElement("tr");
      cell(tr, new Date(e.t).toLocaleTimeString());
      cell(tr, e.action || "");
      cell(tr, e.user || "");
      cell(tr, String(e.status), codeClass(e.status));
      cell(tr, e.reason || "");
      body.append(tr);
    }
  } catch (err) {
    const body = $("activity");
    body.replaceChildren();
    const tr = document.createElement("tr");
    cell(tr, "Cannot read the gateway activity: " + err.message);
    body.append(tr);
  }
  setTimeout(pollActivity, 4000);
}

// ----- gateway tests -----
async function send(action, payload) {
  const token = await auth.currentUser.getIdToken();
  const res = await fetch(base() + "/" + action, {
    method: "POST",
    headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, error: data.error };
}

function addResult(n, status) {
  const s = document.createElement("span");
  s.textContent = "#" + n + "  " + status;
  if (status !== 200) s.className = "bad";
  $("results").append(s);
}

$("flood-btn").addEventListener("click", async () => {
  const bookId = $("test-book").value;
  if (!bookId) { $("test-msg").textContent = "Pick a book first."; return; }
  $("flood-btn").disabled = true;
  $("results").replaceChildren();
  $("test-msg").textContent = "Sending 20 requests (borrow, return, borrow, return ...)...";
  // start with "return" if this admin already holds the book, otherwise with "borrow"
  const loan = await getDoc(doc(db, "loans", auth.currentUser.uid + "_" + bookId));
  let action = loan.exists() && loan.data().status === "active" ? "return" : "borrow";
  let allowed = 0, blocked = 0;
  for (let i = 1; i <= 20; i++) {
    try {
      const r = await send(action, { bookId });
      addResult(i, r.status);
      if (r.status === 429) blocked++;
      if (r.status === 200) { allowed++; action = action === "borrow" ? "return" : "borrow"; }
    } catch (e) { addResult(i, "network error"); }
  }
  $("test-msg").textContent = allowed + " requests were allowed, " + blocked + " were blocked with 429 Too many requests.";
  $("flood-btn").disabled = false;
});

$("bad-btn").addEventListener("click", async () => {
  $("results").replaceChildren();
  try {
    const r = await send("borrow", { bookId: "../../not a valid id" });
    addResult(1, r.status);
    $("test-msg").textContent = "The Worker answered " + r.status + ": " + (r.error || "");
  } catch (e) { $("test-msg").textContent = "Network error: " + e.message; }
});
