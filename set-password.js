#!/usr/bin/env node
// Set (or change) the private room password. Hashes it with scrypt + random salt
// and writes Data/private/password.json — the plaintext is never stored.
//
// Usage:
//   node set-password.js                 # interactive (hidden prompts)
//   node set-password.js --stdin         # non-interactive: reads password twice from stdin
//   ... --stdin --revoke-passkeys        # also delete all saved passkeys
//
// Inside Docker:  docker exec -it anon-chat node set-password.js
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { hashPassword, verifyPassword } = require("./password-util");
const passkeyStore = require("./passkey-store");

const args = process.argv.slice(2);
const useStdin = args.includes("--stdin");
const revokeFlag = args.includes("--revoke-passkeys");

function ask(question, hidden) {
  return new Promise((resolve) => {
    const isTTY = !!process.stdin.isTTY;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: isTTY });
    let muted = false;
    if (hidden && isTTY) {
      // Suppress echo of typed characters while keeping the prompt visible.
      rl._writeToOutput = (str) => {
        if (muted) { if (str.includes("\n")) rl.output.write("\n"); }
        else rl.output.write(str);
      };
    }
    rl.question(question, (answer) => { muted = false; rl.close(); resolve(answer); });
    muted = hidden && isTTY;
  });
}

function fail(msg) {
  process.stderr.write("❌ " + msg + "\n");
  process.exit(1);
}

async function main() {
  const minLen = 4;
  let pw1, pw2;
  let revoke = revokeFlag;

  if (useStdin || !process.stdin.isTTY) {
    // Non-interactive: password on line 1, confirmation on line 2 of stdin.
    // (A single readline pass would swallow line 2, so read stdin to EOF.)
    let raw = "";
    try { raw = fs.readFileSync(0, "utf8"); } catch {}
    const lines = raw.split(/\r?\n/);
    pw1 = lines[0] || "";
    pw2 = lines[1] || "";
  } else {
    pw1 = await ask("New private room password (min " + minLen + " chars): ", true);
    if (!pw1) fail("Empty password — nothing changed.");
    if (pw1.length < minLen) fail("Password too short (min " + minLen + " characters).");
    pw2 = await ask("Confirm password: ", true);
    if (!revokeFlag) {
      const reply = (await ask("Also revoke all saved passkeys? [y/N]: ", false) || "").trim().toLowerCase();
      revoke = reply === "y" || reply === "yes";
    }
  }

  pw1 = String(pw1 == null ? "" : pw1);
  pw2 = String(pw2 == null ? "" : pw2);
  if (!pw1) fail("Empty password — nothing changed.");
  if (pw1 !== pw2) fail("Passwords do not match — nothing changed.");
  // The installer offers the built-in default ("321") on Enter, so accept it from stdin.
  const isDefault = useStdin && verifyPassword(pw1, null);
  if (pw1.length < minLen && !isDefault) fail("Password too short (min " + minLen + " characters).");

  const record = hashPassword(pw1);
  const file = passkeyStore.DATA_FILE.replace(/passkeys\.json$/, "password.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}

  if (revoke) {
    const n = passkeyStore.removeAll();
    process.stderr.write("🗑  Revoked " + n + " saved passkey(s).\n");
  }

  process.stderr.write("✅ Private room password updated (scrypt hash stored in " + file + ")\n");
  process.exit(0);
}

main().catch(e => fail(e && e.message ? e.message : String(e)));
