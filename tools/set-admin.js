// Makes one account an admin (adds the custom claim admin = true).
// Run it from inside the tools folder:  node set-admin.js your-email@gmail.com
// It needs serviceAccountKey.json in this same folder. NEVER upload that file.
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

let serviceAccount;
try {
  serviceAccount = require("./serviceAccountKey.json");
} catch (e) {
  console.error("Could not read tools/serviceAccountKey.json: " + e.message);
  console.error("Download a key from Firebase Console > Project settings > Service accounts and save it here with exactly that name.");
  process.exit(1);
}

const email = process.argv[2];
if (!email) {
  console.error("Usage: node set-admin.js your-email@gmail.com");
  process.exit(1);
}

initializeApp({ credential: cert(serviceAccount) });
const auth = getAuth();

auth.getUserByEmail(email)
  .then((user) => auth.setCustomUserClaims(user.uid, { admin: true }).then(() => user))
  .then((user) => {
    console.log("Success: " + email + " is now an admin (uid " + user.uid + ").");
    console.log("Log out of the website and log in again so the new role is picked up.");
    process.exit(0);
  })
  .catch((err) => {
    console.error("Failed: " + err.message);
    process.exit(1);
  });
