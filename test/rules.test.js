// Security tests for firestore.rules (they run on the Firebase emulator, not on your real data).
// Run with:  firebase emulators:exec --only firestore "npm test"
//
// PROVE THE TESTS WORK: in firestore.rules, find the line
//     allow delete: if isAdmin();          (inside "match /books/{bookId}")
// and change it to
//     allow delete: if signedIn();
// Run the tests again: "a normal user cannot delete a book" must FAIL. Then undo the change.

import { describe, it, before, after, beforeEach } from "node:test";
import fs from "node:fs";
import {
  initializeTestEnvironment, assertFails, assertSucceeds
} from "@firebase/rules-unit-testing";
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, writeBatch, serverTimestamp
} from "firebase/firestore";

const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");

const BOOK = {
  title: "Matilda", author: "Roald Dahl", group: "dahl", tag: "",
  totalCopies: 2, availableCopies: 2
};

let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-sakura-test",
    firestore: { rules: fs.readFileSync("firestore.rules", "utf8"), host, port: Number(port) }
  });
});

after(async () => { await env.cleanup(); });

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "books/matilda"), BOOK);
  });
});

// ----- helpers -----
const anonDb = () => env.unauthenticatedContext().firestore();
const userDb = (uid) => env.authenticatedContext(uid).firestore();
const adminDb = () => env.authenticatedContext("admin1", { admin: true }).firestore();

const loanData = (uid, extra = {}) => ({
  userId: uid, bookId: "matilda", title: "Matilda", status: "active",
  borrowedAt: serverTimestamp(), returnedAt: null, ...extra
});

// Borrow = book counter -1 AND loan record, in one atomic write (like the real app does).
function borrow(db, uid, availableNow, loanExtra = {}) {
  const batch = writeBatch(db);
  batch.update(doc(db, "books/matilda"), { availableCopies: availableNow - 1 });
  batch.set(doc(db, `loans/${uid}_matilda`), loanData(uid, loanExtra));
  return batch.commit();
}

// Return = book counter +1 AND loan becomes "returned", in one atomic write.
function giveBack(db, uid, availableNow) {
  const batch = writeBatch(db);
  batch.update(doc(db, "books/matilda"), { availableCopies: availableNow + 1 });
  batch.update(doc(db, `loans/${uid}_matilda`), { status: "returned", returnedAt: serverTimestamp() });
  return batch.commit();
}

// ===== Books =====
describe("books", () => {
  it("a visitor who is not logged in cannot read books", async () => {
    await assertFails(getDoc(doc(anonDb(), "books/matilda")));
  });

  it("a logged-in user can read books", async () => {
    await assertSucceeds(getDoc(doc(userDb("u1"), "books/matilda")));
  });

  it("a normal user cannot add a book", async () => {
    await assertFails(setDoc(doc(userDb("u1"), "books/new-book"), { ...BOOK, title: "New" }));
  });

  it("a normal user cannot change a book title", async () => {
    await assertFails(updateDoc(doc(userDb("u1"), "books/matilda"), { title: "Hacked" }));
  });

  it("a normal user cannot change the total number of copies", async () => {
    await assertFails(updateDoc(doc(userDb("u1"), "books/matilda"), { totalCopies: 99 }));
  });

  it("a normal user cannot delete a book", async () => {
    await assertFails(deleteDoc(doc(userDb("u1"), "books/matilda")));
  });

  it("an admin can add a valid book", async () => {
    await assertSucceeds(setDoc(doc(adminDb(), "books/new-book"), { ...BOOK, title: "New" }));
  });

  it("an admin cannot add a book with an unknown group", async () => {
    await assertFails(setDoc(doc(adminDb(), "books/bad"), { ...BOOK, group: "hackers" }));
  });

  it("an admin cannot add a book with negative copies", async () => {
    await assertFails(setDoc(doc(adminDb(), "books/bad"), { ...BOOK, totalCopies: -1, availableCopies: -1 }));
  });

  it("an admin cannot add a book with extra unknown fields", async () => {
    await assertFails(setDoc(doc(adminDb(), "books/bad"), { ...BOOK, secret: "x" }));
  });

  it("an admin can edit and delete a book", async () => {
    await assertSucceeds(updateDoc(doc(adminDb(), "books/matilda"), { totalCopies: 5, availableCopies: 5 }));
    await assertSucceeds(deleteDoc(doc(adminDb(), "books/matilda")));
  });
});

// ===== Borrowing =====
describe("borrowing", () => {
  it("a user cannot take a copy without a loan record", async () => {
    await assertFails(updateDoc(doc(userDb("u1"), "books/matilda"), { availableCopies: 1 }));
  });

  it("a user cannot take two copies at once", async () => {
    const db = userDb("u1");
    const batch = writeBatch(db);
    batch.update(doc(db, "books/matilda"), { availableCopies: 0 });
    batch.set(doc(db, "loans/u1_matilda"), loanData("u1"));
    await assertFails(batch.commit());
  });

  it("a user can borrow a book that has copies", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
  });

  it("a user cannot borrow a book with 0 copies left", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "books/matilda"), { availableCopies: 0 });
    });
    await assertFails(borrow(userDb("u1"), "u1", 0));
  });

  it("a user cannot borrow the same book twice", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertFails(borrow(userDb("u1"), "u1", 1));
  });

  it("a user cannot create a loan in someone else's name", async () => {
    const db = userDb("u1");
    const batch = writeBatch(db);
    batch.update(doc(db, "books/matilda"), { availableCopies: 1 });
    batch.set(doc(db, "loans/u2_matilda"), loanData("u2"));
    await assertFails(batch.commit());
  });

  it("a loan with a forged book title is refused", async () => {
    await assertFails(borrow(userDb("u1"), "u1", 2, { title: "Some Other Title" }));
  });

  it("a loan record alone, without the counter change, is refused", async () => {
    await assertFails(setDoc(doc(userDb("u1"), "loans/u1_matilda"), loanData("u1")));
  });
});

// ===== Returning =====
describe("returning", () => {
  it("a user can return a book they borrowed", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertSucceeds(giveBack(userDb("u1"), "u1", 1));
  });

  it("a user cannot return a book they never borrowed", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertFails(updateDoc(doc(userDb("u2"), "books/matilda"), { availableCopies: 2 }));
  });

  it("a user cannot return the same book twice", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertSucceeds(giveBack(userDb("u1"), "u1", 1));
    await assertFails(giveBack(userDb("u1"), "u1", 2));
  });

  it("a user can borrow the book again after returning it", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertSucceeds(giveBack(userDb("u1"), "u1", 1));
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
  });
});

// ===== Loans (privacy) =====
describe("loans", () => {
  it("a user can read their own loan", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertSucceeds(getDoc(doc(userDb("u1"), "loans/u1_matilda")));
  });

  it("a user cannot read someone else's loan", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertFails(getDoc(doc(userDb("u2"), "loans/u1_matilda")));
  });

  it("an admin can read any loan", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertSucceeds(getDoc(doc(adminDb(), "loans/u1_matilda")));
  });

  it("nobody can delete a loan", async () => {
    await assertSucceeds(borrow(userDb("u1"), "u1", 2));
    await assertFails(deleteDoc(doc(userDb("u1"), "loans/u1_matilda")));
    await assertFails(deleteDoc(doc(adminDb(), "loans/u1_matilda")));
  });
});

// ===== Everything else is closed =====
describe("other data", () => {
  it("an unknown collection cannot be read or written", async () => {
    await assertFails(getDoc(doc(userDb("u1"), "secrets/anything")));
    await assertFails(setDoc(doc(userDb("u1"), "secrets/anything"), { a: 1 }));
  });
});
