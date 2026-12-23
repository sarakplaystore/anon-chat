# Anon Chat

Anonymous chat with file sharing — Node.js + Socket.IO, ships with Docker and a one-command VPS installer.

- No account, no signup — pick a display name and chat
- `#Public` room and password-protected `#Private` room
- Password is chosen **during install** and stored as a salted **scrypt** hash (never in plain text)
- **Passkeys**: save Face ID / fingerprint / Windows Hello on your device to unlock `#Private` without typing the password
- Photo & file upload, push notifications, anti-spam rate limits
- Messages persist on disk; files auto-expire after 6 months

---

## 🚀 Install on a VPS (fastest)

**Requirements:** a fresh Linux VPS (Ubuntu 20.04+, Debian 11+, CentOS/Rocky/Alma 8+, Fedora, Arch, or Alpine), `root` or `sudo`, and one port opened for the WebUI (default **3000** — you can pick another during install).

### Option 1 — git clone + auto installer (recommended)

```bash
sudo apt update && sudo apt install -y git curl     # Debian/Ubuntu (skip if already installed)
git clone https://github.com/sarakplaystore/anon-chat.git
cd anon-chat
sudo bash install.sh
```

The installer auto-detects your OS, installs Docker + Compose if missing, asks which **port the WebUI** should use, asks you to pick a **private room password**, lets you choose where chat data lives, then builds and starts the container.

### Option 2 — no git needed (download ZIP/tar and install)

```bash
curl -fsSL https://github.com/sarakplaystore/anon-chat/archive/refs/heads/main.tar.gz | tar xz \
  && cd anon-chat-main && sudo bash install.sh
```

### Option 3 — Docker already installed

```bash
curl -fsSL https://github.com/sarakplaystore/anon-chat/archive/refs/heads/main.tar.gz | tar xz \
  && cd anon-chat-main && sudo docker compose up -d --build
```

### ✅ Open the app

```text
http://YOUR_SERVER_IP:3000
```

`3000` is the default — if you chose a different port at the installer's **WebUI port** prompt, use that instead (e.g. `http://YOUR_SERVER_IP:8080`). The installer prints your URL when it finishes.

Private room password: whatever you typed during installation (press **Enter** at the prompt to keep the default **`321`** — change it later with `docker exec -it anon-chat node set-password.js`).

---

## 🔥 Open the firewall

Examples use the default port **3000** — replace it with the port you chose during installation if you picked a different one.

```bash
# Ubuntu / Debian
sudo ufw allow 3000/tcp

# CentOS / Rocky / Alma / Fedora
sudo firewall-cmd --permanent --add-port=3000/tcp && sudo firewall-cmd --reload
```

Also open **TCP 3000** (or your chosen port) in your VPS provider's control panel / security group (DigitalOcean Firewall, AWS Security Group, Hetzner Firewall, etc.), otherwise the page will time out.

---

## 🧭 What the installer asks

1. If an existing Anon Chat installation is detected (Docker container, data volumes, or systemd service), it shows a menu:
   - **1) Upgrade** — replace the old version and keep your port and data folders (see [Upgrade](#upgrade-to-a-new-version)). Shown for Docker installs only; it finishes here and skips the steps below,
   - **2) Reinstall** — uninstall first (and separately choose whether to delete saved chat data/uploads — defaults to **No** to keep history), then set everything up again,
   - **3) Cancel** (default) — leave the existing install untouched.
2. It detects your OS and updates packages.
3. It installs Docker + Docker Compose (if not present).
4. It asks which **WebUI port** to use (Enter keeps **3000**; any number from 1–65535). The chosen port is written into `docker-compose.yml` as the public port mapping and used in the printed URL — open it in your firewall (see above).
5. It lists disks/mounts with free space:
   - pick a **number** to browse that disk and drill into folders,
   - press **Enter** to type your own public/private data paths.
6. It asks for a **private room password** (entered twice, hidden input, min 4 chars — Enter keeps the default `321`). The password is encrypted with **scrypt + a random salt** inside the freshly built container and written to `Data/private/password.json` (mode `600`) — the plain text is never stored or written to disk. Existing saved passkeys are revoked, since they were unlocked by the old password.
7. It writes `docker-compose.yml` with bind mounts, builds the image, encrypts the password into the data folder and starts it.
8. It prints the URL (with your chosen port) and the exact paths of `messages.json` and the `uploads/` folders.

Keep those printed paths — that is where all chat history and files live. Back them up to move servers.

---

## 🐳 Manual Docker install

```bash
git clone https://github.com/sarakplaystore/anon-chat.git
cd anon-chat
docker compose up -d --build
docker compose logs -f          # watch logs
```

Behind the scenes this builds `Dockerfile` and runs a container named `anon-chat` that restarts automatically (`restart: unless-stopped`). It listens on port **3000** — edit the `ports:` mapping in `docker-compose.yml` for a different one (the installer prompts for this instead).

---

## 🟢 Install without Docker (Node.js 20+)

```bash
git clone https://github.com/sarakplaystore/anon-chat.git
cd anon-chat
npm install --omit=dev
node server.js
```

Run it as a service so it survives reboots — `/etc/systemd/system/anon-chat.service`:

```ini
[Unit]
Description=Anon Chat
After=network.target

[Service]
Type=simple
WorkingDirectory=/root/anon-chat
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now anon-chat
sudo systemctl status anon-chat
```

The server creates `Data/public`, `Data/private` and `/tmp/chat-uploads` automatically.

---

## 🔒 HTTPS (needed for push notifications & passkeys)

Browsers only allow Web Push, service workers and **passkeys** on **HTTPS** (or `localhost`). Point a domain at your VPS and put Caddy in front of it:

```bash
sudo apt install -y caddy
```

`/etc/caddy/Caddyfile`:

```caddyfile
chat.example.com {
    # use the port you chose during install if it isn't 3000
    reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo systemctl reload caddy
```

Caddy gets a free Let's Encrypt certificate automatically. Then open `https://chat.example.com` and close the WebUI port (default 3000) to the public if you no longer need it.

> Nginx alternative: `proxy_pass http://127.0.0.1:3000;` (adjust the port if you changed it) plus `client_max_body_size 200m;` and the WebSocket upgrade headers.

---

## 🔑 Passkeys (passwordless #Private)

Once HTTPS is in place, `#Private` offers two extras:

- **🔑 Sign up a passkey** — right after the correct password is accepted, a "Create passkey" step appears and the browser saves a passkey (Face ID, fingerprint, Windows Hello, screen lock PIN, or a synced passkey from your phone/password manager). Registering a passkey still requires the room password, so strangers can't bind one. **Not now** skips the step until the page is reloaded, and it isn't shown on devices whose passkey is still registered.
- **🔑 Sign in with passkey** — on later visits, click this button instead of typing the password; the browser verifies you locally and the server unlocks the room for that join.

Details:

- Only **public keys** are stored, in `Data/private/passkeys.json` — no private material ever touches the server. Sign-ins are verified with WebAuthn and produce a 5-minute HMAC join token.
- Passkeys are scoped to the exact site (`rpId`) they were created on — `https://chat.example.com` and `http://YOUR_IP:3000` count as different sites.
- Over plain `http://` (not localhost) the buttons are hidden and a hint explains that HTTPS is required.
- **Revoke all passkeys** when changing the password:

```bash
docker exec -it anon-chat node set-password.js     # answers "Also revoke all saved passkeys?" with y
```

---

## 🛠 Manage & update

```bash
cd ~/anon-chat
docker compose logs -f                    # logs
docker compose restart                    # restart
docker compose down                       # stop
```

### Upgrade to a new version

```bash
cd ~/anon-chat
git pull
sudo bash install.sh                      # choose 1) Upgrade
```

- The new version is built **before** the old one is stopped. If it fails to build or start, the old version keeps running or is started again.
- Your port, data folders/volumes and environment variables are read from the existing container. If `docker-compose.yml` has to be rewritten, the previous file is saved as `docker-compose.yml.bak` — re-add any other custom settings (networks, labels…) from it.
- It asks whether to **also delete the old chat data**. The default is **No**, which keeps everything. To delete, answer `y` and then type `DELETE`: messages, uploads, passkeys, push subscriptions and the room password are **permanently erased** and you choose a new password. Other files in your data folders are left alone.
- Running without Docker (systemd)? Use `git pull && npm install --omit=dev && sudo systemctl restart anon-chat` instead.

### Change the private room password later

```bash
docker exec -it anon-chat node set-password.js
```

It asks for the new password twice (hidden), stores only a salted **scrypt** hash in `Data/private/password.json`, and offers to revoke all saved passkeys. Without Docker (plain Node.js): `node set-password.js` or `npm run set-password` in the project folder.

Installed from the tar download instead? Re-run the Option 2 command with a different folder name, then copy your `messages.json` + `uploads/` across.

---

## 🗑️ Uninstall

### Using the installer (recommended)

```bash
cd ~/anon-chat
sudo bash install.sh --uninstall
```

The uninstaller detects any existing `anon-chat` container, Docker volumes, bind-mounted data folders, and `anon-chat.service`. It asks to confirm before uninstalling, and separately asks whether to delete your saved chat data and uploads (defaults to **No** so history is preserved unless you confirm).

### Manual Docker uninstall

```bash
cd ~/anon-chat
docker compose down --rmi local            # keep chat data & uploads
# docker compose down -v --rmi local       # also delete Docker volumes (permanent!)
```

### Manual Node.js / systemd uninstall

```bash
sudo systemctl disable --now anon-chat
sudo rm -f /etc/systemd/system/anon-chat.service
sudo systemctl daemon-reload
```

### Clean up remaining files (optional)

```bash
rm -rf ~/anon-chat                         # delete the repo folder
```

If you no longer need them, also remove any bind-mounted data folders, Caddy/Nginx site config, and firewall rule for the WebUI port.

---

## ⚙️ Config

Settings live at the top of `server.js` (there is no `.env` file). Edit, then rebuild:

```bash
docker compose up -d --build
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port the server listens on inside the container — the public port is chosen at install time and mapped onto it |
| Private room password | `321` if no password file exists | Chosen by the installer / `set-password.js` — stored as a salted **scrypt** hash in `Data/private/password.json` (never edit `server.js` for this) |
| `FILE_EXPIRY` | `180` days | Auto-delete uploaded files after this |
| `MESSAGE_EXPIRY` | `null` | Set ms value to auto-delete messages |
| `RATE_LIMIT` | 10 msgs / 30 s | Anti-spam limits, mute duration, upload limits |
| `MAX_PUBLIC_MB` | `200` | Public room upload size cap |

Private-room upload size is derived from free disk space on the VPS automatically.

---

## 📁 Files

| Path | Purpose |
| --- | --- |
| `server.js` | Main server (Express + Socket.IO) |
| `password-util.js` | scrypt password hashing/verification |
| `set-password.js` | CLI to set/change the private room password |
| `passkey-store.js` | Passkey (WebAuthn) public-key store |
| `upload-store.js` | Uploaded-file metadata store |
| `push-store.js` | Web Push subscriptions store |
| `public/index.html` | Chat UI (incl. passkey sign-in) |
| `public/service-worker.js` | Push notification service worker |
| `install.sh` | One-command VPS installer & uninstaller |
| `test/passkey.test.js` | Password + passkey integration test (`npm test`) |
| `test/upgrade.test.js` | Installer upgrade test with a fake `docker` (`npm test`) |
| `Dockerfile` / `docker-compose.yml` | Container build & orchestration |
| `Data/public`, `Data/private` | `messages.json` per room, `password.json`, `passkeys.json` (Docker volumes by default) |
| `/tmp/chat-uploads` | Uploaded files (volume `chat-uploads`) |

---

## 🩺 Troubleshooting

| Problem | Fix |
| --- | --- |
| Page doesn't load | WebUI port blocked (default 3000, or the one you chose at install) — open it on the OS firewall **and** the provider firewall |
| `permission denied` on `install.sh` | Run with `sudo bash install.sh` |
| Container keeps restarting | `docker compose logs --tail=50` and check the error |
| Private room rejects a password you set | Run `docker exec -it anon-chat node set-password.js` to set it again (the hash lives in `Data/private/password.json`) |
| Passkey buttons don't appear | Passkeys need HTTPS (or `localhost`) — add a domain + Caddy, then reload |
| Notifications never arrive | No HTTPS, or the browser blocked permission — use a domain + Caddy |
| Uploads fail on big files | Increase `client_max_body_size` in Nginx or upload through Caddy/the WebUI port directly |
| Lost chat history after redeploy | Bind mounts were changed — restore the previous `Data/public` + `Data/private` folders |
