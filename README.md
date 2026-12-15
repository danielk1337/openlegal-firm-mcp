# OpenLegal — wspólny serwer MCP źródeł prawa (Linux / macOS)

Samodzielna paczka serwera MCP dla kancelarii (wyciągnięta z `openlegal-rs/tools/firm-mcp-server`).
Hostuje 14 lokalnych źródeł prawa (10 Node + 4 Python, w tym EUR-Lex, EU Law z bazą SQLite i EU Compliance) oraz opcjonalnie zdalny Monitor polityk (`termsmonitor`).

## Szybka instalacja na Linux x86_64 (Debian / Ubuntu / Proxmox LXC)

Pobierz gotową paczkę `openlegal-firm-mcp-linux-x64-bundle.tar.gz` z **Releases** tego repozytorium (zawiera serwer, 10 gotowych źródeł Node z bazami i instalator) i uruchom:

```bash
mkdir -p ~/openlegal-zrodla
tar -xzf openlegal-firm-mcp-linux-x64-bundle.tar.gz -C ~/openlegal-zrodla
cd ~/openlegal-zrodla
bash install-linux.sh --systemd
```

Skrypt:
1. Pobiera i weryfikuje po SHA-256 przypięty **Node.js 24.14.0** i **uv 0.11.33** (lokalnie w `./runtime/`, bez ruszania systemowego Node/Pythona).
2. Rozpakowuje wszystkie **10 gotowych źródeł Node** (ISAP, SAOS, NSA, KRS, EUREKA, EU AI Act, EU Compliance + `regulations.db`, EU SPARQL, EUR-Lex, EU Law + `database.db` + Linux `better_sqlite3.node`).
3. Instaluje Python 3.13 przez `uv` i buduje **4 źródła Pythona** (`kio`, `lawscrapper`, `legalize`, `courtlistener`) z przypiętych commitów i zweryfikowanych hashy.
4. Generuje losowy `FIRM_MCP_TOKEN` w `firm-mcp-server.env` (`chmod 600`), sprawdza wszystkie źródła (`./start.sh --check`) i uruchamia usługę `systemd` (`openlegal-zrodla.service`).

> **Opcjonalnie (Tailscale z automatycznym HTTPS):**
> ```bash
> bash install-linux.sh --systemd --local
> tailscale serve --bg 8443
> ```
> Wtedy w OpenLegal na Windows/macOS wpisujesz `https://<nazwa-hosta>.<tailnet>.ts.net` i token z `firm-mcp-server.env`.

---

## Pełna dokumentacja i opcje

- **Podłączenie w OpenLegal:** *Ustawienia › Źródła prawa › Wspólny serwer źródeł prawa (kancelaria)* → włącz, podaj adres (np. `http://192.168.10.213:8443` w zaufanym LAN albo `https://<host>.<tailnet>.ts.net` w Tailscale), wklej `FIRM_MCP_TOKEN` z `firm-mcp-server.env` → *Sprawdź serwer* → *Zapisz*.
- **Klucze opcjonalne:** dopisz w `firm-mcp-server.env` (`chmod 600`):
  - `TERMS_MONITOR_MCP_TOKEN=...` — włącza zdalne źródło `termsmonitor`,
  - `COURT_LISTENER_API_KEY=...` — włącza `courtlistener`,
  - po zmianie pliku: `systemctl restart openlegal-zrodla`.
- **Bezpieczeństwo:** wszystkie reguły strażnika, tryby zgody (*Włączone* / *Pytaj* / *Wyłączone*), blokada PESEL i podpisany dziennik audytu działają po stronie aplikacji OpenLegal zanim zapytanie wyjdzie z laptopa prawnika. Serwer nie loguje treści zapytań ani odpowiedzi, odrzuca zapytania z przeglądarek (`Origin` → 403) i wymaga tokenu na adresach sieciowych.
