// Integration test: private room password + passkey (WebAuthn) flow.
// Runs the real server on a temp data dir, then drives the HTTP endpoints with
// a synthetic authenticator (hand-rolled CBOR + ES256) to exercise the full
// register → sign-in → join-token chain without a browser.
//
//   npm test   (or: node test/passkey.test.js)
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = 30000 + (process.pid % 20000);
const BASE = `http://localhost:${PORT}`;
const RP_ID = "localhost";
const ORIGIN = `http://localhost:${PORT}`;

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT FAILED: " + msg);
  passed++;
  console.log("  ✓ " + msg);
}

// ---------- minimal CBOR encoder ----------
function cborHead(major, len) {
  if (len < 24) return Buffer.from([(major << 5) | len]);
  if (len < 256) return Buffer.from([(major << 5) | 24, len]);
  return Buffer.from([(major << 5) | 25, (len >> 8) & 0xff, len & 0xff]);
}
function cborMap(entries /* [[keyBuf, valBuf], ...] in canonical order */) {
  return Buffer.concat([cborHead(5, entries.length), ...entries.map(([k, v]) => Buffer.concat([k, v]))]);
}
function cborUintKey(n) { return Buffer.from([n]); } // n < 24
function cborNegKey(n) { return Buffer.from([0x20 + (-1 - n)]); } // -1..-24
function cborStr(s) { const b = Buffer.from(s, "utf8"); return Buffer.concat([cborHead(3, b.length), b]); }
function cborBytes(b) { return Buffer.concat([cborHead(2, b.length), b]); }
function cborUintVal(n) {
  if (n < 24) return Buffer.from([n]);
  if (n < 256) return Buffer.from([24, n]);
  return Buffer.from([25, (n >> 8) & 0xff, n & 0xff]);
}

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---------- synthetic authenticator ----------
const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = publicKey.export({ format: "jwk" });
const credId = crypto.randomBytes(32);
const rpIdHash = crypto.createHash("sha256").update(RP_ID).digest();

function coseP256Key() {
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  return cborMap([
    [cborUintKey(1), cborUintVal(2)],          // kty: EC2
    [cborUintKey(3), Buffer.from([0x26])],     // alg: ES256 (-7)
    [cborNegKey(-1), cborUintVal(1)],          // crv: P-256
    [cborNegKey(-2), cborBytes(x)],            // x
    [cborNegKey(-3), cborBytes(y)],            // y
  ]);
}

function makeRegistrationResponse(challenge) {
  const clientData = JSON.stringify({
    type: "webauthn.create",
    challenge,
    origin: ORIGIN,
    crossOrigin: false,
  });
  const flags = 0x45; // UP | UV | AT
  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([flags]),
    Buffer.alloc(4),              // signCount = 0
    Buffer.alloc(16),             // aaguid
    Buffer.from([0, credId.length]),
    credId,
    coseP256Key(),
  ]);
  // attestationObject: { fmt: "none", attStmt: {}, authData } (canonical key order)
  const attObj = cborMap([
    [cborStr("fmt"), cborStr("none")],
    [cborStr("attStmt"), cborMap([])],
    [cborStr("authData"), cborBytes(authData)],
  ]);
  return {
    id: b64url(credId),
    rawId: b64url(credId),
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64url(Buffer.from(clientData)),
      attestationObject: b64url(attObj),
      transports: ["internal"],
    },
  };
}

function makeAuthenticationResponse(challenge, signCount) {
  const clientData = JSON.stringify({
    type: "webauthn.get",
    challenge,
    origin: ORIGIN,
    crossOrigin: false,
  });
  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([0x05]),          // UP | UV
    Buffer.from([(signCount >>> 24) & 0xff, (signCount >>> 16) & 0xff, (signCount >>> 8) & 0xff, signCount & 0xff]),
  ]);
  const clientHash = crypto.createHash("sha256").update(Buffer.from(clientData)).digest();
  const signature = crypto.sign("sha256", Buffer.concat([authData, clientHash]), privateKey);
  return {
    id: b64url(credId),
    rawId: b64url(credId),
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64url(Buffer.from(clientData)),
      authenticatorData: b64url(authData),
      signature: b64url(signature),
    },
  };
}

// ---------- http helpers ----------
async function post(p, body) {
  const res = await fetch(BASE + p, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

// ---------- test ----------
async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "anon-chat-test-"));
  const server = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT), ANON_DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", d => { serverLog += d; });
  server.stderr.on("data", d => { serverLog += d; });

  try {
    // wait for server
    let ready = false;
    for (let i = 0; i < 50 && !ready; i++) {
      try { ready = (await fetch(BASE + "/limits")).ok; } catch { await new Promise(r => setTimeout(r, 100)); }
    }
    if (!ready) throw new Error("server did not start:\n" + serverLog);

    console.log("• no passkeys yet");
    let r = await post("/passkey/login/options", {});
    assert(r.status === 401, "login/options → 401 when no passkey is saved");

    console.log("• registration requires the room password");
    r = await post("/passkey/register/options", { password: "wrong-password" });
    assert(r.status === 401, "register/options → 401 on wrong password");
    r = await post("/passkey/register/options", { password: "321" });
    assert(r.status === 200 && r.data.options && r.data.options.challenge, "register/options → 200 with default password (legacy hash)");

    console.log("• passkey registration");
    const regChallenge = r.data.options.challenge;
    r = await post("/passkey/register/verify", { label: "test device", response: makeRegistrationResponse(regChallenge) });
    assert(r.status === 200 && r.data.ok === true, "register/verify → 200 for valid attestation");
    const storeFile = path.join(dataDir, "private", "passkeys.json");
    assert(fs.existsSync(storeFile), "passkeys.json persisted");
    const stored = JSON.parse(fs.readFileSync(storeFile, "utf8"));
    assert(stored.length === 1 && stored[0].id === b64url(credId) && stored[0].rpId === RP_ID, "credential stored with rpId");

    // replaying the same registration must fail (challenge is single-use)
    r = await post("/passkey/register/verify", { response: makeRegistrationResponse(regChallenge) });
    assert(r.status === 400, "register/verify → 400 when challenge is replayed");

    console.log("• passkey sign-in");
    r = await post("/passkey/login/options", {});
    assert(r.status === 200 && r.data.options.challenge, "login/options → 200 after registration");
    assert(
      Array.isArray(r.data.options.allowCredentials) &&
      r.data.options.allowCredentials.some(c => c.id === b64url(credId)),
      "login/options lists the stored credential"
    );
    const authChallenge = r.data.options.challenge;
    r = await post("/passkey/login/verify", { response: makeAuthenticationResponse(authChallenge, 1) });
    assert(r.status === 200 && /^\d{13}\.[0-9a-f]{64}$/.test(r.data.token || ""), "login/verify → 200 with HMAC join token");

    // challenge single-use
    r = await post("/passkey/login/verify", { response: makeAuthenticationResponse(authChallenge, 2) });
    assert(r.status === 400, "login/verify → 400 when challenge is replayed");

    // second, independent sign-in also works (fresh challenge, counter keeps rising)
    r = await post("/passkey/login/options", {});
    assert(r.status === 200, "login/options → 200 for a second sign-in");
    r = await post("/passkey/login/verify", { response: makeAuthenticationResponse(r.data.options.challenge, 2) });
    assert(r.status === 200 && r.data.token, "login/verify → 200 again with a higher signature counter");
    const storeNow = JSON.parse(fs.readFileSync(storeFile, "utf8"));
    assert(storeNow[0].counter === 2, "signature counter persisted for clone detection");

    console.log("• password file (scrypt) takes over from the legacy default");
    const { hashPassword } = require("../password-util");
    fs.writeFileSync(
      path.join(dataDir, "private", "password.json"),
      JSON.stringify(hashPassword("new-secret"))
    );
    r = await post("/passkey/register/options", { password: "321" });
    assert(r.status === 401, "register/options → 401 for old default once password file exists");
    r = await post("/passkey/register/options", { password: "new-secret" });
    assert(r.status === 200, "register/options → 200 with the new scrypt-hashed password");

    console.log(`\n✅ ${passed} assertions passed`);
  } finally {
    server.kill("SIGTERM");
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0)).catch(e => {
  console.error("\n❌ " + (e && e.message ? e.message : e));
  process.exit(1);
});
