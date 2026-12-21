#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# --- Parse flags ---
MODE="install"
if [ "$#" -gt 1 ]; then
  echo "❌ Too many arguments."
  echo "Usage: sudo bash install.sh [--uninstall]"
  exit 1
fi
case "${1:-}" in
  "")
    ;;
  --uninstall|-u)
    MODE="uninstall"
    ;;
  --help|-h)
    echo "Usage: sudo bash install.sh [--uninstall]"
    exit 0
    ;;
  *)
    echo "❌ Unknown option: $1"
    echo "Usage: sudo bash install.sh [--uninstall]"
    exit 1
    ;;
esac

if [ "$MODE" = "install" ]; then
  echo "🚀 Installing Anon Chat..."
else
  echo "🗑️  Uninstalling Anon Chat..."
fi

# --- Helpers ---
confirm_yes_no() {
  local prompt="$1"
  local reply=""
  read -r -p "$prompt [y/N]: " reply || reply=""
  case "$reply" in
    [yY]|[yY][eE][sS]) return 0 ;;
    *) return 1 ;;
  esac
}

# Ask for the private room password (hidden input, confirmed twice).
# Sets PRIVATE_PW. Press Enter to keep the default password "321".
prompt_private_password() {
  local pw1="" pw2="" attempt
  echo ""
  echo "🔐 Private room password"
  echo "   Protects the #Private room — min 4 characters."
  echo "   Press Enter to keep the default password: 321"
  for attempt in 1 2 3; do
    read -r -s -p "Password: " pw1
    echo ""
    if [ -z "$pw1" ]; then
      PRIVATE_PW="321"
      echo "ℹ️  Using the default password. Change it later with:"
      echo "    docker exec -it anon-chat node set-password.js"
      return 0
    fi
    if [ "${#pw1}" -lt 4 ]; then
      echo "❌ Too short (min 4 characters). Try again."
      continue
    fi
    read -r -s -p "Confirm password: " pw2
    echo ""
    if [ "$pw1" = "$pw2" ]; then
      PRIVATE_PW="$pw1"
      return 0
    fi
    echo "❌ Passwords do not match. Try again."
  done
  echo "❌ Too many attempts."
  exit 1
}

# Ask which port the WebUI should be reachable on (default 3000).
# Sets WEBUI_PORT — used for the docker port mapping and the printed URL.
prompt_webui_port() {
  local reply
  echo ""
  echo "🌐 WebUI port"
  echo "   Port the chat is reachable at: http://YOUR_SERVER_IP:<port>"
  while true; do
    read -r -p "WebUI port [3000]: " reply
    reply=${reply:-3000}
    if ! [[ "$reply" =~ ^[0-9]{1,5}$ ]]; then
      echo "❌ Port must be a number between 1 and 65535. Try again."
      continue
    fi
    reply=$((10#$reply))
    if [ "$reply" -lt 1 ] || [ "$reply" -gt 65535 ]; then
      echo "❌ Port must be between 1 and 65535. Try again."
      continue
    fi
    WEBUI_PORT="$reply"
    return 0
  done
}

array_contains() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do
    [ "$item" = "$needle" ] && return 0
  done
  return 1
}

is_safe_delete_path() {
  local target="$1"
  [ -n "$target" ] || return 1
  while [ "$target" != "/" ] && [ "${target%/}" != "$target" ]; do
    target="${target%/}"
  done
  case "$target" in
    /|/bin|/boot|/data|/dev|/etc|/home|/lib|/lib64|/media|/mnt|/opt|/proc|/root|/run|/sbin|/srv|/sys|/tmp|/usr|/var)
      return 1
      ;;
  esac
  # Never delete the script directory itself or any parent of it
  case "$SCRIPT_DIR" in
    "$target"|"$target"/*)
      return 1
      ;;
  esac
  return 0
}

detect_compose_optional() {
  COMPOSE=""
  if command -v docker-compose &> /dev/null; then
    COMPOSE="docker-compose"
  elif command -v docker &> /dev/null && docker compose version &> /dev/null; then
    COMPOSE="docker compose"
  fi
}

# --- Detect existing installation ---
detect_existing_install() {
  HAS_EXISTING=false
  HAS_CONTAINER=false
  HAS_SYSTEMD=false
  CONTAINER_STATUS=""
  CONTAINER_IMAGE_ID=""
  CONTAINER_IMAGE_REF=""
  COMPOSE_WORKDIR=""
  EXISTING_VOLUMES=()
  EXISTING_BIND_DIRS=()

  if command -v docker &> /dev/null; then
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "anon-chat"; then
      HAS_CONTAINER=true
      HAS_EXISTING=true
      CONTAINER_STATUS=$(docker inspect --format '{{.State.Status}}' anon-chat 2>/dev/null || true)
      CONTAINER_IMAGE_ID=$(docker inspect --format '{{.Image}}' anon-chat 2>/dev/null || true)
      CONTAINER_IMAGE_REF=$(docker inspect --format '{{.Config.Image}}' anon-chat 2>/dev/null || true)
      COMPOSE_WORKDIR=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' anon-chat 2>/dev/null || true)
      if [ "$COMPOSE_WORKDIR" = "<no value>" ]; then
        COMPOSE_WORKDIR=""
      fi

      local raw_binds=()
      local mtype mname msrc mdst
      while IFS='|' read -r mtype mname msrc mdst; do
        case "$mtype" in
          volume)
            if [ -n "$mname" ] && ! array_contains "$mname" "${EXISTING_VOLUMES[@]}"; then
              EXISTING_VOLUMES+=("$mname")
            fi
            ;;
          bind)
            if [ -n "$msrc" ]; then
              msrc="${msrc%/}"
              if [ -n "$msrc" ] && ! array_contains "$msrc" "${raw_binds[@]}"; then
                raw_binds+=("$msrc")
              fi
            fi
            ;;
        esac
      done < <(docker inspect anon-chat --format '{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}|{{.Destination}}{{"\n"}}{{end}}' 2>/dev/null || true)

      # Omit nested subdirectories (e.g. .../public/uploads when .../public is already listed)
      local b other is_nested
      for b in "${raw_binds[@]}"; do
        is_nested=false
        for other in "${raw_binds[@]}"; do
          if [ "$b" != "$other" ] && [[ "$b" == "$other/"* ]]; then
            is_nested=true
            break
          fi
        done
        if [ "$is_nested" = false ] && ! array_contains "$b" "${EXISTING_BIND_DIRS[@]}"; then
          EXISTING_BIND_DIRS+=("$b")
        fi
      done
    fi

    local vol
    while IFS= read -r vol; do
      if [ -n "$vol" ] && ! array_contains "$vol" "${EXISTING_VOLUMES[@]}"; then
        EXISTING_VOLUMES+=("$vol")
        HAS_EXISTING=true
      fi
    done < <(docker volume ls -q 2>/dev/null | grep -E '(^|[_-])(chat-data|chat-uploads)$' || true)
  fi

  if [ -f /etc/systemd/system/anon-chat.service ]; then
    HAS_SYSTEMD=true
    HAS_EXISTING=true
  fi
}

print_existing_install() {
  echo ""
  echo "⚠️  Existing Anon Chat installation detected:"
  if [ "$HAS_CONTAINER" = true ]; then
    echo "   • Docker container: anon-chat (${CONTAINER_STATUS:-present})"
  fi
  if [ -n "$COMPOSE_WORKDIR" ]; then
    echo "   • Compose folder:   $COMPOSE_WORKDIR"
  fi
  if [ "$HAS_SYSTEMD" = true ]; then
    echo "   • Systemd service:  /etc/systemd/system/anon-chat.service"
  fi
  if [ "${#EXISTING_VOLUMES[@]}" -gt 0 ]; then
    echo "   • Docker volumes:   ${EXISTING_VOLUMES[*]}"
  fi
  if [ "${#EXISTING_BIND_DIRS[@]}" -gt 0 ]; then
    echo "   • Data folders:     ${EXISTING_BIND_DIRS[*]}"
  fi
  echo ""
}

uninstall_anon_chat() {
  detect_compose_optional

  # Ask about deleting persisted data before removing container/volumes
  local delete_data=false
  if [ "${#EXISTING_VOLUMES[@]}" -gt 0 ] || [ "${#EXISTING_BIND_DIRS[@]}" -gt 0 ]; then
    echo "💾 Existing chat data was found:"
    local v d
    for v in "${EXISTING_VOLUMES[@]}"; do
      echo "   • Docker volume: $v"
    done
    for d in "${EXISTING_BIND_DIRS[@]}"; do
      echo "   • Host folder:   $d"
    done
    if confirm_yes_no "Also delete this chat data and uploaded files? (No keeps your history)"; then
      delete_data=true
    fi
  fi

  echo ""
  echo "🗑️  Removing Anon Chat..."

  # Stop & remove compose stack (prefer the original working dir if available)
  if [ -n "$COMPOSE" ]; then
    if [ -n "$COMPOSE_WORKDIR" ] && [ -d "$COMPOSE_WORKDIR" ] && { [ -f "$COMPOSE_WORKDIR/docker-compose.yml" ] || [ -f "$COMPOSE_WORKDIR/compose.yml" ]; }; then
      (cd "$COMPOSE_WORKDIR" && $COMPOSE down --rmi local --remove-orphans) 2>/dev/null || true
    elif [ "$HAS_CONTAINER" = true ] && { [ -f "$SCRIPT_DIR/docker-compose.yml" ] || [ -f "$SCRIPT_DIR/compose.yml" ]; }; then
      (cd "$SCRIPT_DIR" && $COMPOSE down --rmi local --remove-orphans) 2>/dev/null || true
    fi
  fi

  # Fallback: remove container and image directly if still present
  if command -v docker &> /dev/null; then
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "anon-chat"; then
      docker rm -f anon-chat >/dev/null 2>&1 || true
    fi
    if [ -n "$CONTAINER_IMAGE_REF" ]; then
      docker rmi "$CONTAINER_IMAGE_REF" >/dev/null 2>&1 || true
    fi
    if [ -n "$CONTAINER_IMAGE_ID" ]; then
      docker rmi "$CONTAINER_IMAGE_ID" >/dev/null 2>&1 || true
    fi
  fi

  # Stop, disable, and remove systemd service if present
  if [ "$HAS_SYSTEMD" = true ]; then
    systemctl stop anon-chat 2>/dev/null || true
    systemctl disable anon-chat 2>/dev/null || true
    rm -f /etc/systemd/system/anon-chat.service
    systemctl daemon-reload 2>/dev/null || true
    echo "✅ Removed systemd service anon-chat.service"
  fi

  # Remove or preserve chat data
  if [ "$delete_data" = true ]; then
    local v d
    for v in "${EXISTING_VOLUMES[@]}"; do
      if docker volume rm "$v" >/dev/null 2>&1; then
        echo "✅ Removed Docker volume: $v"
      else
        echo "⚠️  Could not remove Docker volume: $v"
      fi
    done
    for d in "${EXISTING_BIND_DIRS[@]}"; do
      if is_safe_delete_path "$d"; then
        if [ -e "$d" ]; then
          rm -rf -- "$d"
          echo "✅ Removed data folder: $d"
        fi
      else
        echo "⚠️  Skipped unsafe path (remove manually if intended): $d"
      fi
    done
  elif [ "${#EXISTING_VOLUMES[@]}" -gt 0 ] || [ "${#EXISTING_BIND_DIRS[@]}" -gt 0 ]; then
    echo "ℹ️  Kept existing chat data and uploads."
  fi

  echo "✅ Anon Chat uninstalled."
}

# --- Handle uninstall mode or existing installation before installing deps ---
detect_existing_install

if [ "$MODE" = "uninstall" ]; then
  if [ "$HAS_EXISTING" = false ]; then
    echo "ℹ️  No existing Anon Chat installation found."
    exit 0
  fi
  print_existing_install
  if ! confirm_yes_no "Uninstall Anon Chat?"; then
    echo "ℹ️  Uninstall cancelled."
    exit 0
  fi
  uninstall_anon_chat
  echo ""
  echo "💡 To also remove the project files, delete: $SCRIPT_DIR"
  echo "   (And remove any Caddy/Nginx config or firewall rule for the WebUI port if no longer needed.)"
  exit 0
fi

if [ "$HAS_EXISTING" = true ]; then
  print_existing_install
  if confirm_yes_no "Uninstall the existing installation and reinstall?"; then
    uninstall_anon_chat
    echo ""
    echo "🔄 Proceeding with reinstall..."
    echo ""
  else
    echo "ℹ️  Installation cancelled. Existing Anon Chat installation was left unchanged."
    exit 0
  fi
fi

# --- Auto-detect OS ---
if [ -f /etc/os-release ]; then
  . /etc/os-release
  OS=$ID
  VER=$VERSION_ID
  echo "📋 Detected: $OS $VER"
else
  echo "❌ Cannot detect OS. Manual install required."
  exit 1
fi

# --- Update packages ---
echo "📦 Updating packages..."
case "$OS" in
  ubuntu|debian)
    apt-get update -qq
    ;;
  centos|rhel|rocky|alma|ol|amzn)
    yum makecache -q
    ;;
  fedora)
    dnf makecache -q
    ;;
  *)
    echo "⚠️ Skipping package update for $OS"
    ;;
esac
echo "✅ Packages updated"

# --- Install prerequisites based on OS ---
install_deps() {
  case "$OS" in
    ubuntu|debian)
      apt-get update -qq
      apt-get install -y ca-certificates curl gnupg lsb-release
      ;;
    centos|rhel|rocky|alma|ol|amzn)
      yum install -y ca-certificates curl gnupg2
      ;;
    fedora)
      dnf install -y ca-certificates curl gnupg2
      ;;
    arch)
      pacman -Sy --noconfirm ca-certificates curl gnupg
      ;;
    alpine)
      apk add --no-cache ca-certificates curl gnupg
      ;;
    *)
      echo "⚠️ Unknown OS: $OS. Trying apt..."
      apt-get update -qq && apt-get install -y ca-certificates curl gnupg
      ;;
  esac
}

# --- Install Docker ---
install_docker() {
  if command -v docker &> /dev/null; then
    echo "✅ Docker already installed: $(docker --version)"
    return
  fi

  echo "📦 Installing Docker..."
  case "$OS" in
    ubuntu|debian)
      install -m 0755 -d /etc/apt/keyrings
      curl -fsSL https://download.docker.com/linux/$OS/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
      chmod a+r /etc/apt/keyrings/docker.gpg
      echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$OS $(lsb_release -cs) stable" > /etc/apt/sources.list.d/docker.list
      apt-get update -qq
      apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
      ;;
    centos|rhel|rocky|alma|ol|amzn)
      yum install -y yum-utils
      yum-config-manager --add-repo https://download.docker.com/linux/$OS/docker-ce.repo
      yum install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
      ;;
    fedora)
      dnf install -y dnf-plugins-core
      dnf config-manager --add-repo https://download.docker.com/linux/$OS/docker-ce.repo
      dnf install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
      ;;
    arch)
      pacman -S --noconfirm docker docker-compose
      ;;
    alpine)
      apk add --no-cache docker docker-compose
      ;;
    *)
      echo "Trying Docker convenience script..."
      curl -fsSL https://get.docker.com | sh || {
        echo "❌ Docker install failed for $OS"
        exit 1
      }
      ;;
  esac

  systemctl enable --now docker 2>/dev/null || true
  echo "✅ Docker installed: $(docker --version)"
}

# --- Install docker-compose (v1 fallback) ---
install_compose() {
  if command -v docker-compose &> /dev/null; then
    echo "✅ docker-compose installed: $(docker-compose --version)"
    return
  fi
  if docker compose version &> /dev/null; then
    echo "✅ docker compose plugin installed: $(docker compose version)"
    return
  fi

  echo "📦 Installing docker-compose..."
  case "$OS" in
    ubuntu|debian)
      apt-get install -y docker-compose 2>/dev/null || true
      ;;
    centos|rhel|rocky|alma|ol|amzn|fedora)
      yum install -y docker-compose-plugin 2>/dev/null || true
      ;;
  esac

  # Fallback: install via pip
  if ! command -v docker-compose &> /dev/null && ! docker compose version &> /dev/null; then
    if command -v pip3 &> /dev/null; then
      pip3 install docker-compose
    elif command -v pip &> /dev/null; then
      pip install docker-compose
    else
      # Download binary directly
      COMPOSE_VER="1.29.2"
      ARCH=$(uname -m)
      case "$ARCH" in
        x86_64) ARCH="x86_64" ;;
        aarch64|arm64) ARCH="aarch64" ;;
        *) echo "⚠️ Unsupported arch: $ARCH"; return ;;
      esac
      curl -L "https://github.com/docker/compose/releases/download/${COMPOSE_VER}/docker-compose-$(uname -s)-${ARCH}" -o /usr/local/bin/docker-compose
      chmod +x /usr/local/bin/docker-compose
      echo "✅ docker-compose binary installed"
    fi
  fi
}

# --- Detect compose command ---
detect_compose() {
  if command -v docker-compose &> /dev/null; then
    COMPOSE="docker-compose"
  elif docker compose version &> /dev/null; then
    COMPOSE="docker compose"
  else
    echo "❌ docker-compose not found. Install manually."
    exit 1
  fi
  echo "🔧 Using: $COMPOSE"
}

# --- Main ---
install_deps
install_docker
install_compose
detect_compose

# --- WebUI port ---
prompt_webui_port
echo "🌐 WebUI port: $WEBUI_PORT"

# --- Data location: default to Host folder (option 2) ---
DATA_CHOICE=2

if [ "$DATA_CHOICE" = "2" ]; then
  # Auto-detect available mounts — filter out tiny/temp mounts
  echo ""
  echo "📦 Available locations:"
  echo "   0) Custom path (type your own)"
  MOUNTS=()
  # Get all mounts with >100MB free, skip virtual/temp filesystems
  while IFS= read -r line; do
    MOUNT=$(echo "$line" | awk '{print $1}')
    SIZE=$(echo "$line" | awk '{print $2}')
    AVAIL=$(echo "$line" | awk '{print $3}')
    # Skip virtual filesystems and tiny mounts
    case "$MOUNT" in /proc|/sys*|/dev*|/run*|/snap*|/boot/efi) continue ;; esac
    MOUNTS+=("$MOUNT|$SIZE|$AVAIL")
  done < <(df -h --output=target,size,avail | grep -E "^/" | awk 'NR>1')

  # Also check common dirs
  for dir in /home /opt /data /var /mnt; do
    if [ -d "$dir" ]; then
      AVAIL=$(df -h "$dir" | tail -1 | awk '{print $4}')
      SIZE=$(df -h "$dir" | tail -1 | awk '{print $2}')
      EXISTS=false
      for m in "${MOUNTS[@]}"; do
        [[ "$m" == "$dir|"* ]] && EXISTS=true
      done
      [ "$EXISTS" = false ] && MOUNTS+=("$dir|$SIZE|$AVAIL")
    fi
  done

  i=1
  for entry in "${MOUNTS[@]}"; do
    MOUNT=$(echo "$entry" | cut -d'|' -f1)
    SIZE=$(echo "$entry" | cut -d'|' -f2)
    AVAIL=$(echo "$entry" | cut -d'|' -f3)
    echo "   $i) $MOUNT  ($AVAIL free / $SIZE total)"
    ((i++))
  done
  echo ""
  read -p "Select mount [Enter=0 custom, 1-$((i-1))]: " MOUNT_CHOICE
  MOUNT_CHOICE=${MOUNT_CHOICE:-0}

  if [ "$MOUNT_CHOICE" = "0" ]; then
    read -p "Enter public room path: " DATA_PUBLIC_PATH
    read -p "Enter private room path: " DATA_PRIVATE_PATH
  else
    SELECTED_ENTRY="${MOUNTS[$((MOUNT_CHOICE-1))]}"
    SELECTED_MOUNT=$(echo "$SELECTED_ENTRY" | cut -d'|' -f1)
    # Drill down — show subfolders
    CURRENT="$SELECTED_MOUNT"
    while true; do
      echo ""
      echo "📂 Current: $CURRENT"
      echo "   0) ✅ Use this folder"
      echo "   1) ../  (go up)"
      SUBS=()
      i=2
      for d in "$CURRENT"/*/; do
        [ -d "$d" ] || continue
        NAME=$(basename "$d")
        [ "$NAME" = "proc" ] || [ "$NAME" = "sys" ] || [ "$NAME" = "dev" ] || [ "$NAME" = "run" ] && continue
        SUBS+=("$d")
        echo "   $i) $NAME/"
        ((i++))
      done
      read -p "Select [0=use here, 1=up, 2-$((i-1))=subfolder]: " DIR_CHOICE
      if [ "$DIR_CHOICE" = "0" ]; then
        break
      elif [ "$DIR_CHOICE" = "1" ]; then
        CURRENT=$(dirname "$CURRENT")
      elif [ "$DIR_CHOICE" -ge 2 ] 2>/dev/null && [ "$DIR_CHOICE" -le $((i-1)) ]; then
        CURRENT="${SUBS[$((DIR_CHOICE-2))]}"
      else
        echo "Invalid choice"
      fi
    done
    DATA_PUBLIC_PATH="${CURRENT%/}/anon-chat/public"
    DATA_PRIVATE_PATH="${CURRENT%/}/anon-chat/private"
  fi

  mkdir -p "$DATA_PUBLIC_PATH" "$DATA_PRIVATE_PATH" "$DATA_PUBLIC_PATH/uploads" "$DATA_PRIVATE_PATH/uploads"
  echo "📁 Public:  $DATA_PUBLIC_PATH"
  echo "📁 Private: $DATA_PRIVATE_PATH"

  # Rewrite docker-compose.yml cleanly
  cat > docker-compose.yml << YAMLEOF
version: "3"
services:
  anon-chat:
    build: .
    image: anon-chat:local
    container_name: anon-chat
    restart: unless-stopped
    ports:
      - "${WEBUI_PORT}:3000"
    volumes:
      - ${DATA_PUBLIC_PATH}:/app/Data/public
      - ${DATA_PRIVATE_PATH}:/app/Data/private
      - ${DATA_PUBLIC_PATH}/uploads:/tmp/chat-uploads/public
      - ${DATA_PRIVATE_PATH}/uploads:/tmp/chat-uploads/private
YAMLEOF
  echo "✅ docker-compose.yml updated with bind mounts"
else
  echo "📁 Using Docker volume (default)"
fi

# --- Private room password ---
if [ -z "${DATA_PRIVATE_PATH:-}" ]; then
  echo "❌ Private room data path is not set — cannot store the room password."
  exit 1
fi
prompt_private_password
if [ -f "$DATA_PRIVATE_PATH/password.json" ]; then
  echo "⚠️  An existing private room password was found — it will be replaced."
fi

# --- Build and start ---
cd "$SCRIPT_DIR"
$COMPOSE down 2>/dev/null || true
$COMPOSE build

# Encrypt the password (scrypt + random salt, via Node inside the freshly built
# image) and write it straight into the private data folder. The plaintext is
# never stored and never written to disk.
echo "🔒 Encrypting private room password (scrypt)..."
if ! printf '%s\n%s\n' "$PRIVATE_PW" "$PRIVATE_PW" \
    | docker run --rm -i -v "$DATA_PRIVATE_PATH:/app/Data/private" anon-chat:local \
      node set-password.js --stdin --revoke-passkeys >/dev/null; then
  echo "❌ Failed to encrypt the private room password. Installation aborted."
  exit 1
fi
if [ ! -f "$DATA_PRIVATE_PATH/password.json" ]; then
  echo "❌ Password file was not created at $DATA_PRIVATE_PATH/password.json. Installation aborted."
  exit 1
fi
chmod 600 "$DATA_PRIVATE_PATH/password.json" 2>/dev/null || true
echo "✅ Private room password set (scrypt hash: $DATA_PRIVATE_PATH/password.json)"

$COMPOSE up -d

# --- Verify ---
sleep 5
STATUS=$(docker ps --filter "name=anon-chat" --format "{{.Status}}")
echo ""
if echo "$STATUS" | grep -q "Up"; then
  echo ""
  echo "✅ Anon Chat is running!"
  echo "🌐 http://$(curl -s ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}'):${WEBUI_PORT}"
  echo "🔓 If the page doesn't load, open TCP ${WEBUI_PORT} in the OS + provider firewall (see README)."
  echo ""
  echo "🔒 Add HTTPS to make notifications work (Web Push requires a secure context)."
  echo ""
  echo "📁 Data locations:"
  if [ "$DATA_CHOICE" = "2" ]; then
    echo "   Public:  $DATA_PUBLIC_PATH/messages.json"
    echo "   Private: $DATA_PRIVATE_PATH/messages.json"
    echo "   Uploads: $DATA_PUBLIC_PATH/uploads/"
  else
    echo "   Chats:  /var/lib/docker/volumes/$(docker volume ls -q | grep chat-data)/_data/"
    echo "   Uploads: /var/lib/docker/volumes/$(docker volume ls -q | grep chat-uploads)/_data/"
  fi
else
  echo "❌ Failed to start. Logs:"
  docker logs anon-chat 2>&1 | tail -10
fi
