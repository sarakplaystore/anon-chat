// Installer upgrade test: runs the real install.sh against a fake `docker`
// command (no Docker needed) and checks what is kept, deleted and rolled back.
//
//   npm test   (or: node test/upgrade.test.js)
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { verifyPassword } = require("../password-util");

const REPO = path.join(__dirname, "..");

// ---------- fake docker (this same file, run through a wrapper script) ----------
function fakeDocker(args) {
  const root = process.env.FAKE_ROOT;
  const file = path.join(root, "state.json");
  const st = JSON.parse(fs.readFileSync(file, "utf8"));
  const exit = (code) => { fs.writeFileSync(file, JSON.stringify(st)); process.exit(code); };
  const out = (lines) => lines.length && console.log(lines.join("\n"));
  const fmt = args[args.indexOf("--format") + 1] || "";
  const c = st.container;
  st.log.push(args.join(" ").split("\n")[0]);

  switch (args[0]) {
    case "ps": if (c) out(["anon-chat"]); exit(0);
    case "volume": exit(0);
    case "inspect":
      if (args.includes("anon-chat") && !c) exit(1);
      if (fmt.includes("PortBindings")) out(["|8088|3000/tcp"]);
      else if (fmt.includes(".Mode")) out(st.mounts.map(m => `${m.type}|${m.name || ""}|${m.src}|${m.dst}||true`));
      else if (fmt.includes(".Mounts") && fmt.includes(".Type")) out(st.mounts.map(m => `${m.type}|${m.name || ""}|${m.src}|${m.dst}`));
      else if (fmt.includes(".Mounts")) out(st.mounts.map(m => m.dst));
      else if (fmt.includes("Config.Env")) out(args.includes("anon-chat") ? ["PATH=/bin", "TZ=Asia/Phnom_Penh"] : ["PATH=/bin"]);
      else if (fmt.includes("State.Status")) out([c.running ? "running" : "exited"]);
      else if (fmt.includes("config-hash")) out(["old-hash"]);
      else if (fmt.includes("working_dir")) out([""]);
      else if (fmt.includes("Config.Image")) out(["anon-chat:local"]);
      else if (fmt.includes(".Image")) out([c.image]);
      exit(0);
    case "tag": st.tags[args[2]] = st.tags[args[1]] || args[1]; exit(0);
    case "rmi": delete st.tags[args[1]]; exit(0);
    case "stop": c.running = false; exit(0);
    case "rm": st.container = null; exit(0);
    case "exec": exit(c && c.running && c.image !== process.env.FAKE_BROKEN ? 0 : 1);
    case "port": out(["3000/tcp -> 0.0.0.0:8088"]); exit(0);
    case "logs": exit(0);
    case "cp": {
      const inside = (p) => path.join(root, "layer", p.replace("anon-chat:/app/", ""));
      const [from, to] = [args[1], args[2]];
      try {
        if (from.startsWith("anon-chat:")) fs.copyFileSync(inside(from), path.join(to, path.basename(from)));
        else { st.restored.push(path.basename(from)); }
      } catch { exit(1); }
      exit(0);
    }
    case "run": {
      if (c.running) exit(1); // data must only be touched while the app is stopped
      const data = path.join(root, "data");
      const i = args.indexOf("anon-chat:local");
      let cmd = args.slice(i + 1);
      if (cmd[0] === "sh") {
        cmd[2] = cmd[2].replaceAll("/app/Data", data).replaceAll("/tmp/chat-uploads", path.join(root, "uploads"));
      }
      const r = spawnSync(cmd[0], cmd.slice(1), { cwd: REPO, stdio: "inherit", env: { ...process.env, ANON_DATA_DIR: data } });
      exit(r.status);
    }
    case "compose":
      if (args[1] === "config") out(["anon-chat new-hash"]);
      if (args[1] === "build") {
        if (process.env.FAKE_BUILD_FAILS) exit(1);
        st.tags["anon-chat:local"] = "sha-new";
      }
      if (args[1] === "up") st.container = { image: st.tags["anon-chat:local"], running: false };
      if (args[1] === "start") st.container.running = true;
      exit(0);
  }
  exit(1);
}

if (process.env.FAKE_ROOT) fakeDocker(process.argv.slice(2));

// ---------- test ----------
let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT FAILED: " + msg);
  passed++;
  console.log("  ✓ " + msg);
}

function scenario(input, { env = {}, mounts } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anon-chat-upgrade-"));
  const put = (p, text) => { const f = path.join(root, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put("app/install.sh", fs.readFileSync(path.join(REPO, "install.sh"), "utf8"));
  put("app/docker-compose.yml", "original compose\n");
  for (const r of ["public", "private"]) {
    put(`data/${r}/messages.json`, '[{"text":"old"}]');
    put(`uploads/${r}/photo.jpg`, "old upload");
  }
  put("data/private/password.json", '"old"');
  put("data/private/passkeys.json", "[{}]");
  put("data/public/not-ours.txt", "keep me");
  put("layer/.vapidkeys", "{}");
  put("layer/Data/push-subscriptions.json", "[]");
  put("state.json", JSON.stringify({
    container: { image: "sha-old", running: true }, tags: { "anon-chat:local": "sha-old" }, log: [], restored: [],
    mounts: mounts || [
      { type: "bind", src: "/srv/my $chat/public", dst: "/app/Data/public" },
      { type: "bind", src: "/srv/my $chat/private", dst: "/app/Data/private" },
      { type: "volume", name: "anon-chat_chat-uploads", src: "/var/lib/x", dst: "/tmp/chat-uploads" },
    ],
  }));
  for (const [name, prefix] of [["docker", ""], ["docker-compose", "compose "]]) {
    put("bin/" + name, `#!/bin/sh\nexec "${process.execPath}" "${__filename}" ${prefix}"$@"\n`);
    fs.chmodSync(path.join(root, "bin", name), 0o755);
  }
  const r = spawnSync("bash", [path.join(root, "app/install.sh")], {
    input, encoding: "utf8",
    env: { ...process.env, ...env, FAKE_ROOT: root, PATH: path.join(root, "bin") + path.delimiter + process.env.PATH },
  });
  const read = (p) => { try { return fs.readFileSync(path.join(root, p), "utf8"); } catch { return null; } };
  const result = { code: r.status, output: r.stdout + r.stderr, read, st: JSON.parse(read("state.json")) };
  result.dataKept = ["data/public/messages.json", "data/private/messages.json", "data/private/password.json",
    "data/private/passkeys.json", "uploads/public/photo.jpg", "uploads/private/photo.jpg"].every(p => read(p) !== null);
  const dir = root;
  result.cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return result;
}

function check(title, input, opts, fn) {
  console.log("• " + title);
  const r = scenario(input, opts);
  try { fn(r); } catch (e) { console.error(r.output); throw e; } finally { r.cleanup(); }
}

try {
  check("Enter at the menu cancels", "\n", {}, (r) => {
    assert(r.code === 0 && r.dataKept && r.st.container.image === "sha-old" && r.st.container.running, "nothing changed");
  });

  check("upgrade, keep data (default)", "1\n\n", {}, (r) => {
    assert(r.code === 0 && r.st.container.image === "sha-new" && r.st.container.running, "new version is running");
    assert(r.dataKept && r.read("data/private/password.json") === '"old"', "chats, uploads, password and passkeys kept");
    assert(r.st.restored.includes(".vapidkeys") && r.st.restored.includes("push-subscriptions.json"), "push notification state carried over");
    const yml = r.read("app/docker-compose.yml");
    assert(yml.includes("'8088:3000/tcp'"), "port kept");
    assert(yml.includes("'/srv/my $$chat/public:/app/Data/public'") && yml.includes("name: 'anon-chat_chat-uploads'"), "data folders and volumes kept");
    assert(yml.includes("'TZ=Asia/Phnom_Penh'") && !yml.includes("PATH="), "custom environment kept");
    assert(r.read("app/docker-compose.yml.bak") === "original compose\n", "previous docker-compose.yml backed up");
    const log = r.st.log;
    assert(log.findIndex(l => l === "compose build") < log.findIndex(l => l === "stop anon-chat"), "old version runs until the new one is built");
    assert(!r.st.tags["anon-chat:previous"], "old image removed");
  });

  check("answering yes without typing DELETE keeps data", "1\ny\nyes\n", {}, (r) => {
    assert(r.code === 0 && r.dataKept && r.st.container.image === "sha-new", "upgraded, data kept");
  });

  check("upgrade and DELETE old data", "1\ny\nDELETE\nnew-secret\nnew-secret\n", {}, (r) => {
    assert(r.code === 0 && r.st.container.image === "sha-new" && r.st.container.running, "new version is running");
    assert(["data/public/messages.json", "data/private/messages.json", "data/private/passkeys.json",
      "uploads/public/photo.jpg", "uploads/private/photo.jpg"].every(p => r.read(p) === null), "messages, uploads and passkeys deleted");
    assert(verifyPassword("new-secret", JSON.parse(r.read("data/private/password.json"))), "new room password set");
    assert(r.read("data/public/not-ours.txt") === "keep me", "unrelated files in the folder left alone");
    assert(!r.st.restored.includes("push-subscriptions.json"), "old push subscriptions not carried over");
  });

  check("DELETE with the default password", "1\ny\nDELETE\n\n", {}, (r) => {
    assert(r.code === 0 && verifyPassword("321", JSON.parse(r.read("data/private/password.json"))), "Enter sets the default password");
  });

  check("build failure", "1\ny\nDELETE\nnew-secret\nnew-secret\n", { env: { FAKE_BUILD_FAILS: "1" } }, (r) => {
    assert(r.code === 1 && r.dataKept && r.st.container.image === "sha-old" && r.st.container.running, "old version still running, no data deleted");
    assert(r.read("app/docker-compose.yml") === "original compose\n", "docker-compose.yml restored");
  });

  check("new version does not start", "1\n\n", { env: { FAKE_BROKEN: "sha-new" } }, (r) => {
    assert(r.code === 1 && r.st.container.image === "sha-old" && r.st.container.running && r.dataKept, "rolled back to the old version with data");
  });

  check("data stored inside the container", "1\n", { mounts: [{ type: "bind", src: "/x", dst: "/app/Data/public" }] }, (r) => {
    assert(r.code === 1 && r.st.container.image === "sha-old" && r.st.container.running, "refuses to upgrade, nothing changed");
  });

  console.log(`\n✅ ${passed} assertions passed`);
} catch (e) {
  console.error("\n❌ " + e.message);
  process.exit(1);
}
