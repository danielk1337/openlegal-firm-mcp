#!/usr/bin/env bash
# Instalator wspólnego serwera źródeł prawa OpenLegal na Linux (x86_64: Debian/Ubuntu/Proxmox).
#
# Użycie:
#   bash install-linux.sh                   # instaluje Node 24, uv, 10 źródeł Node + 4 Pythona, generuje token
#   bash install-linux.sh --systemd         # j.w. + instaluje i uruchamia usługę systemd (0.0.0.0:8443)
#   bash install-linux.sh --systemd --local # j.w., ale nasłuch tylko na 127.0.0.1:8443 (pod Tailscale / Caddy)
#   bash install-linux.sh --skip-python     # pomija 4 źródła Pythona (szybszy start samych 10 źródeł Node)
#
set -euo pipefail

HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
SOURCES_DIR="$HERE/mcp-legal-data"
RUNTIME_DIR="$HERE/runtime"
NODE_DIR="$RUNTIME_DIR/node"
UV_DIR="$RUNTIME_DIR/uv"
ENV_FILE="$HERE/firm-mcp-server.env"
NODE_BUNDLE="$HERE/mcp-legal-node-linux-x64.tar.gz"

NODE_VER="v24.14.0"
NODE_URL="https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz"
NODE_SHA="41cd79bb7877c81605a9e68ec4c91547774f46a40c67a17e34d7179ef11729df"

UV_VER="0.11.33"
UV_URL="https://github.com/astral-sh/uv/releases/download/${UV_VER}/uv-x86_64-unknown-linux-gnu.tar.gz"
UV_SHA="aa9fca823c03289fb6e3460b3dc864f3ea895cafaf9b99247701a67b17d1b018"

INSTALL_SYSTEMD=0
LOCAL_ONLY=0
SKIP_PYTHON=0

while [ $# -gt 0 ]; do
  case "$1" in
    --systemd) INSTALL_SYSTEMD=1 ;;
    --local|--local-only) LOCAL_ONLY=1 ;;
    --skip-python) SKIP_PYTHON=1 ;;
    --node-bundle) shift; NODE_BUNDLE="$1" ;;
    -h|--help)
      sed -n '2,10p' "$0"
      exit 0
      ;;
    *)
      echo "Nieznana opcja: $1" >&2
      exit 2
      ;;
  esac
  shift
done

if [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
  echo "BŁĄD: ten skrypt wymaga systemu Linux x86_64 (wykryto: $(uname -s) $(uname -m))." >&2
  exit 1
fi

say() { printf '\n==> %s\n' "$*"; }

need_tools() {
  local missing=()
  for cmd in curl git openssl tar xz sha256sum; do
    command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    if [ "$(id -u)" -eq 0 ] && command -v apt-get >/dev/null 2>&1; then
      say "Instaluję brakujące narzędzia systemowe: ${missing[*]}"
      apt-get update -qq
      apt-get install -y -qq curl git openssl tar xz-utils ca-certificates
    else
      echo "BŁĄD: brakuje narzędzi: ${missing[*]} (zainstaluj: sudo apt-get install -y curl git openssl tar xz-utils ca-certificates)" >&2
      exit 1
    fi
  fi
}

download_verified() {
  local url="$1" expected="$2" dest="$3"
  curl -fsSL "$url" -o "$dest"
  local actual
  actual="$(sha256sum "$dest" | awk '{print $1}')"
  if [ "$actual" != "$expected" ]; then
    echo "BŁĄD: niezgodna suma SHA-256 dla $url (oczekiwano $expected, otrzymano $actual)" >&2
    rm -f "$dest"
    exit 1
  fi
}

need_tools
mkdir -p "$RUNTIME_DIR" "$SOURCES_DIR"

# 1. Node.js 24.14.0 (linux-x64, lokalnie w ./runtime/node)
if [ ! -x "$NODE_DIR/bin/node" ] || [ "$("$NODE_DIR/bin/node" -v 2>/dev/null || true)" != "$NODE_VER" ]; then
  say "Pobieram przypięty Node.js $NODE_VER (linux-x64)..."
  TMP_NODE="$(mktemp /tmp/node-linux-x64.XXXXXX.tar.xz)"
  trap 'rm -f "$TMP_NODE"' EXIT
  download_verified "$NODE_URL" "$NODE_SHA" "$TMP_NODE"
  rm -rf "$NODE_DIR"
  mkdir -p "$NODE_DIR"
  tar -xJf "$TMP_NODE" --strip-components=1 -C "$NODE_DIR"
  rm -f "$TMP_NODE"
fi
NODE_BIN="$NODE_DIR/bin/node"
echo "Node: $("$NODE_BIN" -v)"

# 2. 10 źródeł Node (prebuilt bundle linux-x64)
if [ -f "$NODE_BUNDLE" ]; then
  say "Rozpakowuję 10 źródeł Node (w tym bazy EU Compliance i EU Law)..."
  tar -xzf "$NODE_BUNDLE" -C "$SOURCES_DIR"
elif [ -f "$SOURCES_DIR/mcp-isap/dist/index.js" ]; then
  say "Źródła Node już są w $SOURCES_DIR"
else
  echo "UWAGA: brak paczki $NODE_BUNDLE i brak źródeł Node w $SOURCES_DIR." >&2
  echo "Pobierz 'openlegal-firm-mcp-linux-x64-bundle.tar.gz' lub 'mcp-legal-node-linux-x64.tar.gz' z GitHub Releases." >&2
  exit 1
fi

# 3. 4 źródła Pythona (.venv przez przypięty uv 0.11.33 + Python 3.13)
if [ "$SKIP_PYTHON" -eq 0 ]; then
  if [ ! -x "$UV_DIR/uv" ]; then
    say "Pobieram przypięty uv $UV_VER (linux-x64)..."
    TMP_UV="$(mktemp /tmp/uv-linux-x64.XXXXXX.tar.gz)"
    download_verified "$UV_URL" "$UV_SHA" "$TMP_UV"
    rm -rf "$UV_DIR"
    mkdir -p "$UV_DIR"
    tar -xzf "$TMP_UV" --strip-components=1 -C "$UV_DIR"
    rm -f "$TMP_UV"
  fi
  UV_BIN="$UV_DIR/uv"
  say "Instaluję Python 3.13 przez uv..."
  "$UV_BIN" python install 3.13

  install_py_source() {
    local repo="$1" upstream="$2" commit="$3" install_pkg="$4"
    local dst="$SOURCES_DIR/$repo"
    local req="$HERE/locks/$repo/requirements.txt"
    say "Buduję źródło Python: $repo ($commit)..."
    rm -rf "$dst"
    mkdir -p "$dst"
    git -C "$dst" init -q
    git -C "$dst" remote add origin "$upstream"
    git -C "$dst" fetch -q --depth 1 origin "$commit"
    git -C "$dst" checkout -q FETCH_HEAD
    local head
    head="$(git -C "$dst" rev-parse HEAD)"
    if [ "$head" != "$commit" ]; then
      echo "BŁĄD: commit $repo ($head) != $commit" >&2
      exit 1
    fi
    "$UV_BIN" venv --python 3.13 "$dst/.venv"
    "$UV_BIN" pip install --python "$dst/.venv/bin/python" --require-hashes --no-deps --only-binary :all: -r "$req"
    if [ "$install_pkg" = "yes" ]; then
      "$UV_BIN" pip install --python "$dst/.venv/bin/python" --no-deps --build-constraints "$HERE/locks/build/hatchling.txt" "$dst"
    fi
  }

  install_py_source "kio-orzeczenia-mcp" "https://github.com/matematicsolutions/kio-orzeczenia-mcp" "9393166be0387877b6cda7859a48e05fbcae572f" "yes"
  install_py_source "law-scrapper-mcp" "https://github.com/numikel/law-scrapper-mcp" "581f29b23ecc169bfe271da4237065c102602a29" "yes"
  install_py_source "legalize-mcp" "https://github.com/matematicsolutions/legalize-mcp" "944721f65598080b27c0cd9151b356217140e0fa" "yes"
  install_py_source "courtlistener-mcp" "https://github.com/Vaquill-AI/courtlistener-mcp" "9078d090ebc16b9bbd15e8034327b9adad6c5223" "no"
fi

# 4. Plik ustawień i token dostępu (zachowuje istniejący plik)
if [ ! -f "$ENV_FILE" ]; then
  say "Generuję losowy FIRM_MCP_TOKEN w $ENV_FILE (chmod 600)..."
  TOKEN="$(openssl rand -base64 48 | tr -d '\n/+=')"
  (
    umask 077
    cat > "$ENV_FILE" <<EOF
FIRM_MCP_TOKEN=$TOKEN
NODE=$NODE_BIN
NODE_BIN=$NODE_BIN
SOURCES_DIR=$SOURCES_DIR
PORT=8443
# Opcjonalnie dopisz poniższe klucze:
# TERMS_MONITOR_MCP_TOKEN=...
# COURT_LISTENER_API_KEY=...
EOF
  )
  chmod 600 "$ENV_FILE"
else
  say "Zachowuję istniejący plik $ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

# 5. Sprawdzenie gotowości źródeł
say "Sprawdzam źródła (./start.sh --check):"
chmod +x "$HERE/start.sh" "$HERE/server.mjs"
"$HERE/start.sh" --check

# 6. Opcjonalna usługa systemd
if [ "$INSTALL_SYSTEMD" -eq 1 ]; then
  if [ "$(id -u)" -ne 0 ]; then
    echo "BŁĄD: --systemd wymaga roota (uruchom z sudo)." >&2
    exit 1
  fi
  START_ARGS="--public"
  if [ "$LOCAL_ONLY" -eq 1 ]; then
    START_ARGS=""
  fi
  SERVICE_USER="${SUDO_USER:-root}"
  say "Instaluję usługę systemd: openlegal-zrodla.service (użytkownik: $SERVICE_USER, tryb: ${START_ARGS:-127.0.0.1})"
  cat > /etc/systemd/system/openlegal-zrodla.service <<EOF
[Unit]
Description=OpenLegal - wspolny serwer zrodel prawa MCP
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$HERE
ExecStart=$HERE/start.sh $START_ARGS
Restart=always
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now openlegal-zrodla.service
  sleep 1
  systemctl --no-pager --full status openlegal-zrodla.service || true
fi

TOKEN_SHOW="$(grep '^FIRM_MCP_TOKEN=' "$ENV_FILE" | cut -d= -f2-)"
IP_HINT="$(hostname -I 2>/dev/null | awk '{print $1}')"
cat <<EOF

========================================================================
GOTOWE! Wspólny serwer MCP OpenLegal jest przygotowany.
========================================================================
Folder:  $HERE
Token:   $TOKEN_SHOW
Adres:   http://${IP_HINT:-<IP-SERWERA>}:8443   (lub przez Tailscale: tailscale serve --bg 8443)

Ręczny start:
  cd "$HERE" && ./start.sh --public      # sieć LAN (0.0.0.0:8443)
  cd "$HERE" && ./start.sh               # tylko localhost (np. za Tailscale / Caddy)

Test połączenia:
  curl -H "Authorization: Bearer $TOKEN_SHOW" http://127.0.0.1:8443/health
========================================================================
EOF
