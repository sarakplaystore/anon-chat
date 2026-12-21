// Passkey (WebAuthn) credential store — public keys only, never any private material.
const fs = require("fs");
const path = require("path");

const DATA_FILE = path.join(process.env.ANON_DATA_DIR || path.join(__dirname, "Data"), "private", "passkeys.json");

function load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); }
  catch { return []; }
}

function save(store) {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
  } catch (e) { console.error("passkey store save failed:", e.message); }
}

function getAll() { return load(); }

// Find a credential by its base64url credential ID.
function find(id) {
  if (!id) return null;
  return load().find(c => c.id === id) || null;
}

// Insert or replace a credential with the same ID. Returns true when added.
function add(cred) {
  const store = load();
  const idx = store.findIndex(c => c.id === cred.id);
  if (idx >= 0) store[idx] = { ...store[idx], ...cred };
  else store.push(cred);
  save(store);
  return idx < 0;
}

function updateCounter(id, counter) {
  const store = load();
  const cred = store.find(c => c.id === id);
  if (!cred) return;
  cred.counter = counter;
  save(store);
}

function removeAll() {
  const store = load();
  try { fs.unlinkSync(DATA_FILE); } catch {}
  return store.length;
}

module.exports = { getAll, find, add, updateCounter, removeAll, DATA_FILE };
