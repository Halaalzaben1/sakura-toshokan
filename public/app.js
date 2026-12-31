// Sakura Toshokan - Friday version:
// landing page, log in / sign up, books by author, borrowing history, and an admin role.
// Borrow and return now go through the Cloudflare Worker gateway (login check, input check,
// rate limit, logging). The Worker uses the user's own token, so the Firestore rules still decide.
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import { getPerformance } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-performance.js";
import {
  getAuth, onAuthStateChanged, createUserWithEmailAndPassword,
  signInWithEmailAndPassword, signOut
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
  getFirestore, collection, query, orderBy, where, onSnapshot, writeBatch, doc,
  addDoc, deleteDoc, runTransaction, serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

import { firebaseConfig } from "./firebase-config.js";
import { GATEWAY_URL } from "./gateway-config.js";

const app = initializeApp(firebaseConfig);
getPerformance(app);
const auth = getAuth(app);
const db = getFirestore(app);

// Page elements
const $ = (id) => document.getElementById(id);
const authSection = $("auth-section");
const booksSection = $("books-section");
const userBar = $("user-bar");
const authMessage = $("auth-message");
const booksMessage = $("books-message");
const bookList = $("book-list");
const historyList = $("history-list");
const landing = $("landing-section");
const chipBox = $("chips");
const countEl = $("count");

const GROUPS = {
  dahl:     { name: "Roald Dahl",       color: "#e0803c" },
  rowling:  { name: "J.K. Rowling",     color: "#7a4fa3" },
  christie: { name: "Agatha Christie",  color: "#2f6f86" },
  japan:    { name: "Japanese authors", color: "#d9547a" },
  wisdom:   { name: "Wisdom & life",    color: "#4f8f6b" },
  other:    { name: "Other",            color: "#8a7f86" }
};
const FILTER_KEYS = ["all", "dahl", "rowling", "christie", "japan", "wisdom", "other"];

// [title, author, group, copies, optional tag]  (only used by the admin "Load sample books" button)
const SAMPLE_BOOKS = [
  ["Matilda", "Roald Dahl", "dahl", 3],
  ["The Witches", "Roald Dahl", "dahl", 3],
  ["Charlie and the Chocolate Factory", "Roald Dahl", "dahl", 4],
  ["James and the Giant Peach", "Roald Dahl", "dahl", 2],
  ["The BFG", "Roald Dahl", "dahl", 3],
  ["Harry Potter and the Philosopher's Stone", "J.K. Rowling", "rowling", 5],
  ["Harry Potter and the Chamber of Secrets", "J.K. Rowling", "rowling", 4],
  ["Harry Potter and the Prisoner of Azkaban", "J.K. Rowling", "rowling", 4],
  ["Harry Potter and the Goblet of Fire", "J.K. Rowling", "rowling", 3],
  ["Harry Potter and the Order of the Phoenix", "J.K. Rowling", "rowling", 3],
  ["Harry Potter and the Half-Blood Prince", "J.K. Rowling", "rowling", 3],
  ["Harry Potter and the Deathly Hallows", "J.K. Rowling", "rowling", 4],
  ["Fantastic Beasts and Where to Find Them", "J.K. Rowling", "rowling", 2],
  ["Murder on the Orient Express", "Agatha Christie", "christie", 3],
  ["And Then There Were None", "Agatha Christie", "christie", 4],
  ["Death on the Nile", "Agatha Christie", "christie", 3],
  ["The Murder of Roger Ackroyd", "Agatha Christie", "christie", 2],
  ["Rashomon and Other Stories", "Ryunosuke Akutagawa", "japan", 2],
  ["Kappa", "Ryunosuke Akutagawa", "japan", 1],
  ["Kokoro", "Natsume Soseki", "japan", 3],
  ["No Longer Human", "Osamu Dazai", "japan", 3],
  ["The Cat Who Saved Books", "Sosuke Natsukawa", "japan", 2, "Library story"],
  ["Before the Coffee Gets Cold", "Toshikazu Kawaguchi", "japan", 3, "Cozy read"],
  ["Days at the Morisaki Bookshop", "Satoshi Yagisawa", "japan", 2, "Cozy read"],
  ["Wabi Sabi: Japanese Wisdom for a Perfectly Imperfect Life", "Beth Kempton", "wisdom", 2],
  ["Kokoro: Japanese Wisdom for a Life Well Lived", "Beth Kempton", "wisdom", 2],
  ["The Spotted Zebra Bazaar", "Raphaelle Giordano", "wisdom", 2],
  ["Your Second Life Begins When You Realise You Only Have One", "Raphaelle Giordano", "wisdom", 3]
];

function say(el, text, ok = false) {
  el.textContent = text;
  el.classList.toggle("ok", ok);
}

function friendlyError(err) {
  if (err.code === "gateway") return err.message;
  switch (err.code) {
    case "auth/email-already-in-use": return "That email already has an account. Try Log in.";
    case "auth/weak-password": return "Password must be at least 6 characters.";
    case "auth/invalid-email": return "That email address does not look right.";
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found": return "Wrong email or password.";
    case "auth/too-many-requests": return "Too many tries. Wait a minute and try again.";
    case "permission-denied": return "Not allowed by the security rules.";
    case "app/no-copies": return "Sorry, no copies are available right now.";
    case "app/already-borrowed": return "You already have this book.";
    case "app/not-borrowed": return "You do not have this book.";
    case "app/book-missing": return "That book no longer exists.";
    case "app/total-too-low": return "Total copies cannot be lower than the copies that are borrowed right now.";
    default: return "Something went wrong: " + (err.code || err.message);
  }
}

const appError = (code) => ({ code });

// ----- Sign up / log in / log out -----
$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  say(authMessage, "");
  try {
    await signInWithEmailAndPassword(auth, $("email").value.trim(), $("password").value);
  } catch (err) { say(authMessage, friendlyError(err)); }
});

$("signup-btn").addEventListener("click", async () => {
  say(authMessage, "");
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email || password.length < 6) {
    say(authMessage, "Enter an email and a password of at least 6 characters.");
    return;
  }
  try {
    await createUserWithEmailAndPassword(auth, email, password);
  } catch (err) { say(authMessage, friendlyError(err)); }
});

$("logout-btn").addEventListener("click", () => signOut(auth));

// ----- Landing page <-> login form -----
function showView(name) {           // "landing" or "login" (only used while logged out)
  landing.hidden = name !== "landing";
  authSection.hidden = name !== "login";
  $("go-login").hidden = name !== "landing";
  $("back-btn").hidden = name !== "login";
  say(authMessage, "");
}
$("go-login").addEventListener("click", () => showView("login"));
$("hero-login").addEventListener("click", () => showView("login"));
$("back-btn").addEventListener("click", () => showView("landing"));

// ----- State -----
let stopBooks = null;
let stopLoans = null;
let allBooks = [];                  // [{id, title, author, group, tag, totalCopies, availableCopies}]
let myLoans = [];                   // [{id, bookId, title, status, borrowedAt, returnedAt}]
let filter = "all";
let isAdmin = false;
let editingId = null;               // book id being edited by the admin, or null
let busy = false;                   // true while a borrow / return / admin action is running
let sureDeleteId = null;            // book id waiting for the second "delete" click

const activeBookIds = () => new Set(myLoans.filter((l) => l.status === "active").map((l) => l.bookId));

// ----- Tabs: Library / My borrowing -----
function showTab(name) {
  $("lib-panel").hidden = name !== "lib";
  $("hist-panel").hidden = name !== "hist";
  $("tab-lib").setAttribute("aria-pressed", String(name === "lib"));
  $("tab-hist").setAttribute("aria-pressed", String(name === "hist"));
}
$("tab-lib").addEventListener("click", () => showTab("lib"));
$("tab-hist").addEventListener("click", () => showTab("hist"));

// ----- Drawing the page -----
function drawChips() {
  chipBox.replaceChildren();
  for (const k of FILTER_KEYS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = k === "all" ? "All" : GROUPS[k].name;
    b.setAttribute("aria-pressed", String(k === filter));
    b.addEventListener("click", () => { filter = k; drawChips(); drawBooks(); });
    chipBox.append(b);
  }
}

function miniButton(text, cls, onClick, disabled = false) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "mini " + cls;
  b.textContent = text;
  b.disabled = disabled;
  b.addEventListener("click", onClick);
  return b;
}

function drawBooks() {
  bookList.replaceChildren();
  $("sample-btn").hidden = !(isAdmin && allBooks.length === 0);
  const shown = filter === "all" ? allBooks : allBooks.filter((b) => b.group === filter);
  countEl.textContent = shown.length + (shown.length === 1 ? " book" : " books");
  if (allBooks.length === 0) {
    const p = document.createElement("li");
    p.className = "empty";
    p.textContent = isAdmin ? "No books yet. Add one above or load the sample books."
                            : "No books yet. Please check back later.";
    bookList.append(p);
    return;
  }
  const mine = activeBookIds();
  for (const b of shown) {
    const li = document.createElement("li");
    li.className = "book";
    li.style.setProperty("--c", (GROUPS[b.group] || GROUPS.other).color);

    const left = document.createElement("div");
    const title = document.createElement("div");
    title.className = "book-title";
    title.textContent = b.title;          // textContent: never runs HTML from the data
    const author = document.createElement("div");
    author.className = "book-author";
    author.textContent = b.author;
    left.append(title, author);
    if (b.tag) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = b.tag;
      left.append(tag);
    }

    const right = document.createElement("div");
    right.className = "book-actions";
    const copies = document.createElement("div");
    copies.className = "copies" + (b.availableCopies === 0 ? " none" : "");
    copies.textContent = b.availableCopies === 0 ? "All borrowed" : `${b.availableCopies} of ${b.totalCopies} available`;
    right.append(copies);

    const btns = document.createElement("div");
    btns.className = "book-btns";
    if (mine.has(b.id)) {
      btns.append(miniButton("Return", "ghost", () => returnBook(b), busy));
    } else {
      btns.append(miniButton("Borrow", "", () => borrowBook(b), busy || b.availableCopies < 1));
    }
    if (isAdmin) {
      btns.append(miniButton("Edit", "ghost", () => startEdit(b), busy));
      const del = miniButton(sureDeleteId === b.id ? "Sure? Click again" : "Delete",
        "danger" + (sureDeleteId === b.id ? " sure" : ""), () => deleteBook(b), busy);
      btns.append(del);
    }
    right.append(btns);

    li.append(left, right);
    bookList.append(li);
  }
}

const fmtDate = (ts) => {
  if (!ts) return "";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) + " " +
         d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
};

function drawHistory() {
  historyList.replaceChildren();
  if (myLoans.length === 0) {
    const p = document.createElement("li");
    p.className = "empty";
    p.textContent = "You have not borrowed any books yet.";
    historyList.append(p);
    return;
  }
  const ms = (l) => (l.borrowedAt && l.borrowedAt.toMillis ? l.borrowedAt.toMillis() : Date.now());
  const sorted = [...myLoans].sort((a, b) => ms(b) - ms(a));
  for (const l of sorted) {
    const li = document.createElement("li");
    li.className = "book";
    li.style.setProperty("--c", l.status === "active" ? "#b8375e" : "#4f8f6b");
    const left = document.createElement("div");
    const title = document.createElement("div");
    title.className = "book-title";
    title.textContent = l.title;
    const when = document.createElement("div");
    when.className = "book-author";
    when.textContent = "Borrowed: " + fmtDate(l.borrowedAt) +
      (l.status === "returned" ? "   Returned: " + fmtDate(l.returnedAt) : "");
    left.append(title, when);
    const st = document.createElement("div");
    st.className = "loan-status" + (l.status === "returned" ? " done" : "");
    st.textContent = l.status === "active" ? "Not returned yet" : "Returned";
    li.append(left, st);
    historyList.append(li);
  }
}

// ----- Live data from Firestore -----
function startBooks() {
  const q = query(collection(db, "books"), orderBy("title"));
  stopBooks = onSnapshot(q, (snap) => {
    allBooks = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    drawBooks();
  }, (err) => say(booksMessage, friendlyError(err)));
}

function startLoans(uid) {
  const q = query(collection(db, "loans"), where("userId", "==", uid));
  stopLoans = onSnapshot(q, (snap) => {
    myLoans = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    drawBooks();
    drawHistory();
  }, (err) => say(booksMessage, friendlyError(err)));
}

// ----- Borrow and return (one transaction = all steps happen together or not at all) -----
async function runAction(fn, okText) {   // returns true if it worked
  if (busy) return false;
  busy = true;
  say(booksMessage, "");
  drawBooks();
  let worked = false;
  try {
    await fn();
    say(booksMessage, okText, true);
    worked = true;
  } catch (err) { say(booksMessage, friendlyError(err)); }
  busy = false;
  drawBooks();
  return worked;
}

// Talks to the Cloudflare Worker. It checks the login, the request and the rate limit,
// then does the borrow/return in Firestore with this user's own token.
async function callGateway(action, bookId) {
  const token = await auth.currentUser.getIdToken();
  let res;
  try {
    res = await fetch(GATEWAY_URL.replace(/\/+$/, "") + "/" + action, {
      method: "POST",
      headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ bookId })
    });
  } catch (e) {
    throw { code: "gateway", message: "Cannot reach the gateway. Check your internet and try again." };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw { code: "gateway", message: (data.error || ("Gateway error " + res.status)) + (data.detail ? "  [" + data.detail + "]" : "") };
  return data;
}

function borrowBook(book) {
  return runAction(() => callGateway("borrow", book.id), "Borrowed: " + book.title);
}

function returnBook(book) {
  return runAction(() => callGateway("return", book.id), "Returned: " + book.title);
}

// ----- Admin: add, edit, delete -----
function resetForm() {
  editingId = null;
  $("admin-form").reset();
  $("admin-title").textContent = "Admin: add a book";
  $("f-save").textContent = "Add book";
  $("f-cancel").hidden = true;
}

function startEdit(book) {
  editingId = book.id;
  $("f-title").value = book.title;
  $("f-author").value = book.author;
  $("f-group").value = book.group;
  $("f-copies").value = book.totalCopies;
  $("f-tag").value = book.tag || "";
  $("admin-title").textContent = "Admin: edit \"" + book.title + "\"";
  $("f-save").textContent = "Save changes";
  $("f-cancel").hidden = false;
  $("admin-form").scrollIntoView({ block: "nearest" });
}

$("f-cancel").addEventListener("click", resetForm);

$("admin-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const data = {
    title: $("f-title").value.trim(),
    author: $("f-author").value.trim(),
    group: $("f-group").value,
    tag: $("f-tag").value.trim(),
    totalCopies: parseInt($("f-copies").value, 10)
  };
  if (!data.title || !data.author || !Number.isInteger(data.totalCopies) || data.totalCopies < 0) {
    say(booksMessage, "Please fill in the title, the author and a number of copies.");
    return;
  }
  if (editingId) {
    const ref = doc(db, "books", editingId);
    runAction(() => runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw appError("app/book-missing");
      const old = snap.data();
      const borrowed = old.totalCopies - old.availableCopies;
      if (data.totalCopies < borrowed) throw appError("app/total-too-low");
      tx.update(ref, { ...data, availableCopies: data.totalCopies - borrowed });
    }), "Book updated.").then((ok) => { if (ok) resetForm(); });
  } else {
    runAction(() => addDoc(collection(db, "books"), { ...data, availableCopies: data.totalCopies }),
      "Book added.").then((ok) => { if (ok) $("admin-form").reset(); });
  }
});

function deleteBook(book) {
  if (sureDeleteId !== book.id) {            // first click: ask again
    sureDeleteId = book.id;
    drawBooks();
    setTimeout(() => { if (sureDeleteId === book.id) { sureDeleteId = null; drawBooks(); } }, 4000);
    return;
  }
  sureDeleteId = null;
  runAction(() => deleteDoc(doc(db, "books", book.id)), "Book deleted: " + book.title);
}

// ----- Sample books (admin only, and only when the library is empty) -----
$("sample-btn").addEventListener("click", () => runAction(async () => {
  const batch = writeBatch(db);
  for (const [title, author, group, copies, tag] of SAMPLE_BOOKS) {
    const id = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
    batch.set(doc(db, "books", id), {
      title, author, group, tag: tag || "", totalCopies: copies, availableCopies: copies
    });
  }
  await batch.commit();
}, "Sample books loaded."));

// ----- Show the right part of the page for logged-in / logged-out -----
onAuthStateChanged(auth, async (user) => {
  if (user) {
    const token = await user.getIdTokenResult();     // custom claims live here
    isAdmin = token.claims.admin === true;
    landing.hidden = true;
    authSection.hidden = true;
    $("go-login").hidden = true;
    $("back-btn").hidden = true;
    booksSection.hidden = false;
    userBar.hidden = false;
    $("admin-form").hidden = !isAdmin;
    $("admin-badge").hidden = !isAdmin;
    $("admin-badge").style.cursor = "pointer";
    $("admin-badge").title = "Open the admin page";
    $("admin-badge").onclick = () => { location.href = "admin.html"; };
    $("user-email").textContent = user.email;
    $("password").value = "";
    showTab("lib");
    drawChips();
    if (!stopBooks) startBooks();
    if (!stopLoans) startLoans(user.uid);
  } else {
    isAdmin = false;
    booksSection.hidden = true;
    userBar.hidden = true;
    showView("landing");
    allBooks = [];
    myLoans = [];
    filter = "all";
    resetForm();
    bookList.replaceChildren();
    historyList.replaceChildren();
    say(booksMessage, "");
    if (stopBooks) { stopBooks(); stopBooks = null; }
    if (stopLoans) { stopLoans(); stopLoans = null; }
  }
});
