# Media Share Comms

A self-hosted, transceiver-styled media-share communicator for friends (desktop & Android). Send local videos, images/GIFs, or links (YouTube, TikTok, Reddit, Facebook, Instagram) into shared rooms and play them simultaneously in a floating, non-focus-stealing, always-on-top overlay window.

## Repository Structure

```text
.
├── apps/
│   ├── client/          # Desktop app: Tauri v2 (Rust) + React 19 + Vite + TypeScript
│   ├── mobile/          # Android app: Capacitor + Kotlin native foreground service & overlays
│   └── server/          # Backend: Fastify 5 + WebSocket + Drizzle ORM + PostgreSQL + ffmpeg/yt-dlp
├── packages/
│   └── shared/          # Shared Zod schemas, constants, and TypeScript contracts
├── deploy/              # Caddyfile for VPS deployment
├── docs/                # Deployment guides & first-run checklist
└── docker-compose.yml   # PostgreSQL + Server + optional Cloudflare Tunnel / Caddy profiles
```

---

## 1. Prerequisites — Installing from Scratch

You need **Docker** (to run the server + PostgreSQL + `ffmpeg` + up-to-date `yt-dlp` cleanly) and the **Node.js + pnpm + Rust + Tauri v2** toolchain (to run or build the desktop client).

### Windows 10 / 11 (x64)

Open **PowerShell** (as regular user; some `winget` installers will prompt for elevation):

1. **Git**
   ```powershell
   winget install --id Git.Git -e
   ```
2. **Node.js 22 LTS & pnpm**
   ```powershell
   winget install --id OpenJS.NodeJS.LTS -e
   ```
   Restart PowerShell, then enable Corepack and activate the pinned `pnpm` version:
   ```powershell
   corepack enable
   corepack prepare pnpm@12.21.0 --activate
   ```
3. **Visual Studio C++ Build Tools (required by Rust & Tauri)**
   - Download and run [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/), or install via winget:
     ```powershell
     winget install --id Microsoft.VisualStudio.2022.BuildTools -e
     ```
   - In the Visual Studio Installer, select the **"Desktop development with C++"** workload (includes MSVC compiler and Windows 10/11 SDK).
4. **Rust Toolchain (`rustup`)**
   ```powershell
   winget install --id Rustlang.Rustup -e
   ```
   Restart PowerShell and verify:
   ```powershell
   rustc --version
   cargo --version
   ```
5. **Microsoft Edge WebView2 Runtime**
   - Preinstalled on Windows 11.
   - On Windows 10, if not installed, download the [Evergreen Bootstrapper](https://developer.microsoft.com/en-us/microsoft-edge/webview2/).
6. **Docker Desktop (Recommended for running the server)**
   ```powershell
   winget install --id Docker.DockerDesktop -e
   ```
   Start Docker Desktop and ensure the **WSL 2** backend is enabled.

---

### Linux (Ubuntu / Debian, Fedora, Arch / Manjaro)

1. **System packages & Tauri v2 native dependencies**

   - **Ubuntu 22.04 / 24.04 & Debian 12+:**
     ```bash
     sudo apt-get update
     sudo apt-get install -y \
       git curl wget file build-essential pkg-config \
       libwebkit2gtk-4.1-dev \
       libgtk-layer-shell-dev \
       libssl-dev \
       libayatana-appindicator3-dev \
       librsvg2-dev \
       libxdo-dev
     ```
   - **Fedora:**
     ```bash
     sudo dnf group install "C Development Tools and Libraries"
     sudo dnf install -y \
       git curl wget file pkg-config \
       webkit2gtk4.1-devel \
       gtk-layer-shell-devel \
       openssl-devel \
       libappindicator-gtk3-devel \
       librsvg2-devel \
       xdotool-devel
     ```
   - **Arch Linux / Manjaro:**
     ```bash
     sudo pacman -S --needed \
       git curl wget file base-devel pkgconf \
       webkit2gtk-4.1 \
       gtk-layer-shell \
       openssl \
       libappindicator-gtk3 \
       librsvg \
       xdotool
     ```

2. **Node.js 22 LTS & pnpm**
   Install Node.js 22 LTS (via [NodeSource](https://github.com/nodesource/distributions), `nvm`, or your distro package manager), then enable `pnpm`:
   ```bash
   corepack enable
   corepack prepare pnpm@12.21.0 --activate
   node -v   # >= 22.0.0
   pnpm -v   # 12.x
   ```

3. **Rust Toolchain (`rustup`)**
   ```bash
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   source "$HOME/.cargo/env"
   rustc --version
   cargo --version
   ```

4. **Docker Engine & Docker Compose Plugin (Recommended for running the server)**
   Install [Docker Engine](https://docs.docker.com/engine/install/) with the `docker-compose-plugin`, then allow running Docker without `sudo`:
   ```bash
   sudo usermod -aG docker "$USER"
   # Log out and log back in (or run `newgrp docker`)
   docker compose version
   ```

---

## 2. Clone & Install Workspace Dependencies

Run on both **Windows (PowerShell)** and **Linux (bash/zsh)**:

```bash
git clone https://github.com/Danrejk/Media-Share-Comms.git
cd Media-Share-Comms
pnpm install --frozen-lockfile
pnpm --filter @media-share/shared build
```

---

## 3. Configure Environment Variables (`.env`)

Copy `.env.example` to `.env`:

- **Linux:**
  ```bash
  cp .env.example .env
  ```
- **Windows (PowerShell):**
  ```powershell
  Copy-Item .env.example .env
  ```

Edit `.env` and replace the placeholder secrets:

| Variable | Required | Description |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | Yes | Strong password for the internal PostgreSQL container. |
| `SERVER_JOIN_PASSWORD` | Yes | Shared server registration password you give to friends. |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Optional | Pre-seeds an admin account on startup. If omitted, the **first registered user** automatically receives the `admin` role. |
| `CORS_ORIGIN` | Yes | Comma-separated allowed origins. Keep `tauri://localhost,http://tauri.localhost,http://localhost:1420` so both Linux/macOS (`tauri://localhost`), Windows WebView2 (`http://tauri.localhost`), and Vite dev (`http://localhost:1420`) work. |
| `CLOUDFLARE_TUNNEL_TOKEN` | Phase 1 only | Cloudflare Zero Trust tunnel token if hosting from your PC. |
| `PUBLIC_DOMAIN` / `ACME_EMAIL` | Phase 2 only | Domain and email for automatic Let's Encrypt HTTPS via Caddy on a VPS. |

> Never commit `.env` to git.

---

## 4. Start the Server

### Option A: Docker Compose (Recommended — Windows & Linux)

Docker builds the server image with Node.js 22, `ffmpeg`, and the latest `yt-dlp` from PyPI, runs PostgreSQL 16 on an isolated internal network, and automatically applies Drizzle migrations and seeds the default `Główny` room.

```bash
docker compose up -d --build postgres server
```

Verify the server is healthy:

- **Linux:**
  ```bash
  curl -fsS http://127.0.0.1:3000/health
  ```
- **Windows (PowerShell):**
  ```powershell
  Invoke-RestMethod http://127.0.0.1:3000/health
  ```

Expected output: `{"status":"ok","database":"connected",...}`.

To view logs or stop the stack:

```bash
docker compose logs -f server
docker compose down          # stop containers, keep DB & media volumes
docker compose down -v       # stop containers AND wipe DB & media volumes
```

### Option B: Run the Server Natively Without Docker (Optional)

If you prefer running the server directly on your host machine, you also need:
- **PostgreSQL 16** running locally (update `DATABASE_URL` in `.env` accordingly)
- **`ffmpeg`** and **`ffprobe`** on your `PATH`
- **Latest `yt-dlp`** on your `PATH` (install via Python `pip install -U "yt-dlp[default]"` — **do not** use outdated distro packages like Debian's `apt install yt-dlp`, as YouTube/TikTok/Facebook/Instagram break old versions)
- A writable local directory for `MEDIA_STORAGE_DIR` (e.g. `./storage` instead of `/app/storage`)

Then run:

```bash
pnpm --filter @media-share/shared build
pnpm db:migrate
pnpm db:seed
pnpm --filter @media-share/server dev
```

---

## 5. Run or Build the Desktop Client (Tauri v2)

Make sure `@media-share/shared` is built (`pnpm --filter @media-share/shared build`), then:

### Development Mode (Hot Reload)

Starts Vite on `http://localhost:1420` and launches the native Tauri v2 desktop app (both `main` and `overlay` windows + system tray):

```bash
pnpm --filter client tauri dev
```

### Production Desktop Installer Build

Compiles the frontend and bundles a standalone desktop app:

```bash
pnpm --filter client tauri build
```

- **Windows output:** `apps/client/src-tauri/target/release/bundle/nsis/*.exe`
- **Linux output:** `apps/client/src-tauri/target/release/bundle/appimage/*.AppImage`

> **Note:** For unsigned local builds without an Ed25519 updater key, if Tauri prompts for signing keys because `createUpdaterArtifacts` is enabled, you can build without updater artifacts via:
> ```bash
> pnpm --filter client tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
> ```

### Browser-Only UI Preview (Optional, No Native Overlay/Tray)

```bash
pnpm --filter client dev
# Open http://localhost:1420 in your browser
```

### Auto-aktualizacje, wydanie 1-click i Admin Push (PL)

- **Automatyczne aktualizacje (Ed25519):** klient desktopowy Tauri v2 pobiera podpisane paczki z `GitHub Releases` (`latest.json`). 5 sekund po zalogowaniu sprawdza w tle dostępność nowej wersji; możesz też wywołać sprawdzenie ręcznie z dolnego paska albo z zasobnika systemowego (tray) i śledzić pasek postępu pobierania.
- **Wydanie jednym kliknięciem (1-Click Release):** na GitHubie otwórz **Actions -> Release Desktop Client -> Run workflow**, podaj opcjonalną wersję (np. `0.2.0`), notatki wydania (`release_notes`) i zostaw `draft: false`. Workflow automatycznie podbije wersję (`scripts/bump-version.mjs`), zbuduje i podpisze instalatory dla Windowsa (`.exe`) oraz Linuksa (`.AppImage`) i opublikuje `latest.json`. Lokalnie wersję podbijesz też poleceniem:
  ```bash
  pnpm release:bump 0.2.0
  ```
- **Admin Push (powiadomienie znajomych na żywo):** po opublikowaniu wydania na GitHubie wejdź w aplikacji do zakładki **Admin / Diagnostyka**, kliknij **„Pobierz najnowszą wersję z GitHuba”**, a potem **„Wyślij powiadomienie do znajomych”** — wszyscy podłączeni użytkownicy ze starszą wersją natychmiast dostaną okno aktualizacji.

---

## 6. First Login & Sharing with Friends

1. Launch the desktop client and set **Server URL** to `http://localhost:3000` (or your public HTTPS domain).
2. Switch to the **Register** tab, pick a username/password, and enter `SERVER_JOIN_PASSWORD` from `.env`.
3. If `ADMIN_USERNAME` was not set in `.env`, this first account automatically becomes `admin`.
4. To expose the server to friends without opening router ports:
   - **Phase 1 (PC self-hosting via Cloudflare Tunnel):** set `CLOUDFLARE_TUNNEL_TOKEN` in `.env`, point your Cloudflare Tunnel Public Hostname to `http://server:3000`, and run:
     ```bash
     docker compose --profile cloudflare up -d --build
     ```
   - **Phase 2 (External VPS with automatic HTTPS via Caddy):** set `PUBLIC_DOMAIN` and `ACME_EMAIL` in `.env`, point your DNS A/AAAA record to the VPS, and run:
     ```bash
     docker compose --profile vps up -d --build
     ```
   - **Dokku + GHCR auto-deploy on release:** see [`docs/DOKKU_DEPLOY.md`](docs/DOKKU_DEPLOY.md).

For a full deployment, Ed25519 auto-updater signing, and Windows / KDE Wayland live test checklist, see [`docs/FIRST_RUN_CHECKLIST.md`](docs/FIRST_RUN_CHECKLIST.md).

---

## 7. Development & Verification Commands

```bash
pnpm build          # Build shared, server, and client frontend
pnpm typecheck      # Strict TypeScript check across all packages
pnpm lint           # ESLint across the monorepo
pnpm test           # Vitest unit & integration suites (shared, server, client)
```

Rust / Tauri checks:

```bash
cd apps/client/src-tauri
cargo check --all-targets
cargo test
```

---

## 8. Troubleshooting

- **Windows — `link.exe` not found during `tauri dev` / `tauri build`:** Install the **"Desktop development with C++"** workload in Visual Studio Build Tools and restart your terminal.
- **Windows — CORS error when connecting from the built `.exe`:** Ensure `CORS_ORIGIN` in `.env` includes `http://tauri.localhost` (WebView2 uses `http://tauri.localhost` in production builds).
- **Linux (KDE Wayland) — Overlay position / always-on-top:** When the compositor supports `zwlr_layer_shell_v1` (KDE Plasma/KWin, wlroots/Sway), overlay windows are mapped as native layer-shell surfaces on the overlay layer, so they stay above normal windows without forcing X11 and use layer margins instead of `set_position` for positioning. Compositors without layer-shell support (e.g. GNOME/Mutter) fall back to regular windows, where Wayland intentionally does not allow applications to force always-on-top. Linux builds link against `libgtk-layer-shell` (install `libgtk-layer-shell-dev` / `gtk-layer-shell-devel` / `gtk-layer-shell`).
- **Linux — WebKitGTK performance:** Linux automatically uses a reduced-effects mode (no CSS `filter` / `backdrop-filter` / `mix-blend-mode`, continuous LED/CRT animations stopped) so WebKitGTK does not re-rasterize the whole UI on every keystroke or video frame. Windows keeps the full visual effects.
- **Linux — Drag & drop and multi-file upload:** WebKitGTK's HTML5 file drop is unreliable, so Linux uses Tauri's native drop events (`tauri.linux.conf.json` keeps `dragDropEnabled: true`) with the scoped `asset://` protocol to read dropped files. Dropping or selecting multiple files queues a batch: videos/images are sent to the room queue, while audio files are sent as voice messages. Windows/browser keep the HTML5 drag & drop path and multi-file picker.
- **Linux — `permission denied` on Docker socket:** Run `sudo usermod -aG docker "$USER"` and start a new login session.
- **Links failing to download (`yt-dlp` errors):** Rebuild the server image (`docker compose build --no-cache server`) to pull the latest `yt-dlp` release from PyPI.
- **YouTube bot verification (`Sign in to confirm you're not a bot`) or Reddit/Instagram login walls (`requires account authentication` / `Reddit blocked the request or requires login`):**
  1. Export a Netscape `cookies.txt` containing your YouTube, Reddit, and/or Instagram cookies (e.g. using the *"Get cookies.txt LOCALLY"* browser extension — use a throwaway/secondary account if you prefer).
  2. Save it next to `docker-compose.yml` as `./cookies.txt` (gitignored, and ensure it is readable by the non-root container user `uid 1001`, e.g. `chmod 644 cookies.txt`), uncomment `- ./cookies.txt:/app/cookies.txt:ro` in `docker-compose.yml`, and set `YTDLP_COOKIES_FILE=/app/cookies.txt` in `.env`. (Reddit requests automatically pass `--impersonate chrome` alongside cookies when `curl_cffi` is available.)
  3. Restart the server: `docker compose up -d server`. (The server copies `cookies.txt` to a private per-job temp file in `/tmp` so the read-only mount stays untouched.)

### Szybkie wysyłanie z menu kontekstowego (PPM / Right-Click)

Aplikacja desktopowa automatycznie rejestruje wpis **„Wyślij do Media Share Comms”** w menu kontekstowym systemowego menedżera plików (bez uprawnień administratora/root):

- **Windows 10 / 11:** wpisy per-user pod `HKCU\Software\Classes\SystemFileAssociations\.<ext>\shell\MediaShareCommsSend` oraz `AppUserModelId` dla cichych powiadomień WinRT (automatycznie sprzątane podczas odinstalowania instalatora NSIS).
- **Linux (Arch Linux, KDE Plasma 6/5 na Wayland/X11, GNOME, Cinnamon, XFCE, MATE, LXQt/LXDE, XDG):**
  - **Dolphin (KDE):** `$XDG_DATA_HOME/kio/servicemenus/` (Plasma 6, z `chmod +x`) oraz `$XDG_DATA_HOME/kservices5/ServiceMenus/` (Plasma 5)
  - **Files / Nautilus (GNOME):** bez-zależnościowy skrypt `$XDG_DATA_HOME/nautilus/scripts/Wyślij do Media Share Comms` oraz rozszerzenie `nautilus-python` (Nautilus 3.0 i 4.0) w `$XDG_DATA_HOME/nautilus-python/extensions/`
  - **Nemo (Cinnamon):** `$XDG_DATA_HOME/nemo/actions/`
  - **Thunar (XFCE):** bezpieczny wpis w `$XDG_CONFIG_HOME/Thunar/uca.xml` (zachowuje istniejące akcje)
  - **Caja (MATE) / PCManFM(-Qt) / uniwersalny XDG:** skrypty Caja, akcje `file-manager/actions` oraz wpis `NoDisplay=true` w `applications/`
  - **AppImage:** automatycznie używa ścieżki `$APPIMAGE` zamiast tymczasowego punktu montowania.

#### Jak to działa i sterowanie CLI
- Kliknięcie **Wyślij do Media Share Comms** wywołuje binarkę w trybie bezokienkowym (`--send-file <ścieżka>...`), nie otwiera głównego okna ani nie przejmuje fokusu — wysyła media bezpośrednio do aktywnego pokoju (klipy wideo są automatycznie przycinane do limitu pokoju na serwerze, obrazy używają domyślnego czasu ekspozycji) i pokazuje systemowe powiadomienie z wynikiem.
- Integrację można włączyć lub wyłączyć checkboxem **Menu PPM** w pasku sterowania odbiornika (obok **Autostart**) lub z terminala:
  - `--register-context-menu` — ręczna rejestracja wpisów bez uruchamiania GUI
  - `--unregister-context-menu` — usunięcie wszystkich wpisów menu kontekstowego
  - `--send-file <plik1> [plik2...]` — natychmiastowa bezokienkowa wysyłka do aktywnego pokoju
