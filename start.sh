#!/bin/sh
# Uruchamia wspólny serwer źródeł prawa kancelarii (OpenLegal). Ustawienia: plik `firm-mcp-server.env` obok tego
# skryptu (KLUCZ=wartość, jedna na linię) albo zmienne środowiska. Szczegóły: README.md. W pliku trzymaj sekrety:
#   FIRM_MCP_TOKEN=...            token dostępu laptopów do tego serwera
#   COURT_LISTENER_API_KEY=...    klucz CourtListener (opcjonalnie)
#   TERMS_MONITOR_MCP_TOKEN=...   klucz Monitora polityk i regulaminów (Terms Monitor; opcjonalnie, bez niego
#                                 źródło termsmonitor nie jest serwowane)
#
#   ./start.sh            tylko ten komputer (127.0.0.1) — np. za Caddy albo `tailscale serve`
#   ./start.sh --public   cała sieć kancelarii (0.0.0.0) — wymaga FIRM_MCP_TOKEN
#   ./start.sh --check    pokazuje, które źródła są zainstalowane, i kończy
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if [ -f "$HERE/firm-mcp-server.env" ]; then
  # Plik z tokenem: tylko dla właściciela.
  case "$(uname -s)" in
    Darwin) MODE=$(stat -f '%Lp' "$HERE/firm-mcp-server.env") ;;
    *) MODE=$(stat -c '%a' "$HERE/firm-mcp-server.env") ;;
  esac
  case "$MODE" in
    600 | 400) ;;
    *)
      echo "firm-mcp-server.env musi mieć uprawnienia 600 (chmod 600 \"$HERE/firm-mcp-server.env\")." >&2
      exit 2
      ;;
  esac
  set -a
  # shellcheck disable=SC1091
  . "$HERE/firm-mcp-server.env"
  set +a
fi

NODE=${NODE:-$(command -v node || true)}
if [ -z "$NODE" ]; then
  echo "Brak Node.js. Zainstaluj Node.js 22 lub nowszy (zalecany 24 LTS) i spróbuj ponownie." >&2
  exit 2
fi
MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
if [ "$MAJOR" -lt 22 ]; then
  echo "Node.js $("$NODE" --version) jest za stary; potrzebny 22 lub nowszy (zalecany 24 LTS)." >&2
  exit 2
fi

export SOURCES_DIR="${SOURCES_DIR:-$HERE/mcp-legal-data}"
exec "$NODE" "$HERE/server.mjs" "$@"
