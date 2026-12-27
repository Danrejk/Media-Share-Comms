# Checklista pierwszego uruchomienia (Media Share Comms v0.1)

Krótki przewodnik wdrożenia serwera, konfiguracji Cloudflare Tunnel, podpisu auto-updatera Tauri oraz testu na żywo na **Windowsie (WebView2)** i **Linuksie (KDE Wayland / WebKitGTK)**.

---

## 1. Przygotowanie `.env` i start serwera w Dockerze

1. Skopiuj plik konfiguracyjny i uzupełnij sekrety:
   ```bash
   cp .env.example .env
   ```
2. Ustaw w `.env`:
   - `POSTGRES_PASSWORD` — mocne hasło do lokalnej bazy PostgreSQL.
   - `SERVER_REGISTRATION_PASSWORD` — wspólne hasło serwera, które podasz znajomym do rejestracji kont.
   - `ADMIN_USERNAME` i `ADMIN_PASSWORD` — opcjonalne dane pierwszego konta administratora (jeśli zostawisz puste, rolę `admin` automatycznie dostanie pierwsza zarejestrowana osoba).
   - `CORS_ORIGIN` — zostaw obsługę klienta desktopowego Tauri (`http://localhost:1420,http://tauri.localhost,https://tauri.localhost`).
3. Zbuduj i uruchom kontenery PostgreSQL + serwer:
   ```bash
   docker compose up -d --build postgres server
   ```
4. Sprawdź stan zdrowia serwera:
   ```bash
   curl -fsS http://127.0.0.1:3000/health
   ```
   Oczekiwana odpowiedź to HTTP `200` ze statusem `"status": "ok"` i `"database": "connected"`.

> [!TIP]
> Po uruchomieniu zaloguj się jako admin w kliencie i sprawdź w zakładce **Admin / Diagnostyka**, czy widać wersję `yt-dlp` z roku 2026+ oraz poprawny limit dysku `2 GB`.

---

## 2. Konfiguracja Cloudflare Tunnel (Faza 1 — hosting z PC)

1. Wejdź do **Cloudflare Zero Trust -> Networks -> Tunnels** i utwórz nowy tunel typu **Cloudflared**.
2. Skopiuj wygenerowany **Tunnel Token** i wklej go do `.env` jako:
   ```dotenv
   CLOUDFLARE_TUNNEL_TOKEN=<twój_token_tunelu>
   ```
3. W panelu Cloudflare dla utworzonego tunelu dodaj **Public Hostname** (np. `mediashare.twojadomena.pl`):
   - **Type:** `HTTP`
   - **URL:** `server:3000` (wewnętrzna nazwa usługi w prywatnej sieci Dockera — bez wystawiania portu 3000 ani Postgresa na routerze).
   - **WebSockets:** domyślnie włączone w Cloudflare Tunnel (wymagane dla `/ws`).
4. Uruchom serwer razem z profilem `cloudflare`:
   ```bash
   docker compose --profile cloudflare up -d --build
   ```
5. Zweryfikuj zdalnie endpoint `https://mediashare.twojadomena.pl/health`.

---

## 3. Auto-updater (Ed25519), wydanie 1-click i Admin Push

Auto-updater Tauri v2 używa podpisu kryptograficznego **Ed25519** — klucz publiczny jest zapisany w [`apps/client/src-tauri/tauri.conf.json`](../apps/client/src-tauri/tauri.conf.json) (`plugins.updater.pubkey`), a klucz prywatny oraz hasło w sekretach repozytorium GitHub (`TAURI_SIGNING_PRIVATE_KEY` i `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).

### Publikacja nowej wersji jednym kliknięciem (GitHub Actions)
1. Wejdź na GitHubie do **Actions -> Release Desktop Client -> Run workflow**.
2. Wypełnij pola formularza:
   - `version` (opcjonalnie) — np. `0.2.0`; workflow sam podbije wersję we wszystkich plikach (`package.json`, `apps/client/package.json`, `tauri.conf.json`, `Cargo.toml`) przez `scripts/bump-version.mjs`. Zostaw puste, aby użyć bieżącej wersji z repozytorium.
   - `release_notes` — krótki opis zmian widoczny na GitHub Releases i w oknie aktualizacji u znajomych.
   - `draft` — zostaw `false`, aby wydanie od razu było publiczne i widoczne dla auto-updatera (`releases/latest/download/latest.json`).
3. Alternatywnie możesz podbić wersję lokalnie i wypchnąć tag:
   ```bash
   pnpm release:bump 0.2.0
   git commit -am "chore: release v0.2.0"
   git tag v0.2.0 && git push origin main --tags
   ```

> [!NOTE]
> Jeśli musisz wygenerować nową parę kluczy Ed25519 od zera: uruchom `pnpm --filter client exec tauri signer generate -w ~/.tauri/media-share-comms.key`, wklej zawartość pliku `.pub` do `plugins.updater.pubkey` w `tauri.conf.json`, a prywatny klucz i hasło zapisz w **Settings -> Secrets and variables -> Actions** jako `TAURI_SIGNING_PRIVATE_KEY` oraz `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Nigdy nie commituj pliku `.key`.

### Jak działają aktualizacje i Admin Push
- **Cichy check przy starcie i przycisk ręczny:** 5 sekund po zalogowaniu klient Tauri automatycznie sprawdza `latest.json`; możesz też kliknąć **Sprawdź aktualizacje** w dolnym pasku lub menu traya. Podczas instalacji widać pasek postępu (`downloading` -> `installing` -> `restarting`).
- **Admin Push (powiadomienie na żywo do znajomych):** po zakończeniu workflow `Release Desktop Client` otwórz w aplikacji zakładkę **Admin / Diagnostyka**, kliknij **„Pobierz najnowszą wersję z GitHuba”**, a następnie **„Wyślij powiadomienie do znajomych”**. Połączeni znajomi ze starszą wersją natychmiast zobaczą okno aktualizacji.

---

## 4. Test na żywo na desktopie: Windows (WebView2) i Linux (KDE Wayland)

Przejdź poniższe punkty na docelowym komputerze z dwoma kontami (albo samemu z użyciem lokalnego serwera):

### Test podstawowy i tray / autostart
- [ ] Logowanie z hasłem serwera i ponowne uruchomienie aplikacji — sprawdź, czy sesja odtwarza się automatycznie bez ponownego wpisywania hasła.
- [ ] Zamknięcie głównego okna przyciskiem `X` — okno powinno schować się do zasobnika systemowego (tray), a proces pozostać aktywny.
- [ ] Dwustronna synchronizacja tray <-> okno główne: **Mute/Unmute** oraz **Nie przeszkadzać (AFK)** przełączone z traya natychmiast aktualizują dolny pasek odbiornika i odwrotnie.
- [ ] Przełączenie autostartu w dolnym pasku nie zwraca błędu (na Linuksie tworzy wpis `~/.config/autostart/`, na Windowsie klucz `Run` w rejestrze użytkownika).

### Okno `overlay` (focus + autoplay + przesuwanie + proporcje)
- [ ] **Brak kradzieży fokusu (Windows + KDE Wayland):** miej aktywną grę w trybie Borderless Windowed lub otwarty edytor tekstu/komunikator i wyślij klip. Okno `overlay` musi wyskoczyć na wierzchu (`alwaysOnTop`), ale kursor i fokus klawiatury muszą pozostać w poprzedniej aplikacji.
- [ ] **Ukrywanie po zakończeniu klipu (Windows) i proporcje:** po zakończeniu odtwarzania okno `overlay` natychmiast znika; zmiana między klipem `16:9` a `9:16` zachowuje stałą powierzchnię i zakotwiczenie w narożniku.
- [ ] **Przesuwanie i rozmiar:** złap pasek górny okna `overlay`, przesuń w inne miejsce i zmień rozmiar; po schowaniu i ponownym pokazaniu przy kolejnym klipie okno powinno pojawić się w zapamiętanej pozycji (oraz wrócić do bezpiecznych granic po odpięciu drugiego monitora).
- [ ] **Autoplay z dźwiękiem:** pierwszy klip od uruchomienia aplikacji (gdy nikt jeszcze nie klikał w okno `overlay`) powinien odtworzyć wideo **z dźwiękiem** bez `NotAllowedError`.
- [ ] **Brak możliwości zamknięcia overlay:** okno `overlay` nie ma przycisku `X` i ignoruje próbę zamknięcia (`Alt+F4`).

### Funkcje QoL, Walkie-Talkie czat, moderacja i diagnostyka
- [ ] **Przeciąganie plików (Drag & Drop) i `Ctrl+V`:** upuść jeden lub kilka plików (wideo/obraz/audio) w dowolnym miejscu głównego okna (także na zakładce linku) albo wklej obrazek/link ze schowka `Ctrl+V`. Wiele plików trafia do paczki wysyłania (wideo/obrazki do kolejki, audio jako głosówki). Na Linuxie (KDE Wayland/X11) sprawdź też przeciąganie z Dolphina.
- [ ] **Walkie-Talkie czat i overlay na pulpicie:** wyślij wiadomość na czacie pokoju — na ekranie odbiorców (poza trybem AFK) w prawym dolnym rogu powinien pojawić się przezroczysty, klikalny na wylot komunikat Walkie-Talkie z dźwiękiem krótkofalówki i zniknąć po 7 sekundach.
- [ ] **Cięcie i status `media:status`:** po wysłaniu linku widać etapy (`downloading` -> `transcoding` -> `sanitizing` -> `enqueued`) i w trakcie odtwarzania klipu działa synchronizacja czasu.
- [ ] **Kultura kolejki:** własny oczekujący klip w kolejce ma przycisk **Anuluj** (`DELETE`), a podczas odtwarzania aktywny jest przycisk **Vote-skip (`X/Y`)**.
- [ ] **Nudge (Szturchnij) i osobny suwak SFX:** kliknięcie **Szturchnij** lekko trzęsie oknem odbiorców online i gra dźwięk powiadomienia na poziomie suwaka **SFX** (niezależnym od głośności klipów); drugie kliknięcie przed upływem 30s jest zablokowane cooldownem; odbiorca w trybie **AFK** nie dostaje ani dźwięku, ani potrząśnięcia.
- [ ] **Panel Admin / Diagnostyka i Admin Push:** zweryfikuj widoczność pingu (`RTT`), `Δt` (`clockOffsetMs`), wersji klienta, paska zużycia dysku (`X MB / 2 GB`), ręcznego przycisku czyszczenia, listy banów z przyciskiem **Odbanuj** oraz sekcji **Aktualizacje klienta (Push do znajomych)**.

### 5. Szybkie wysyłanie z eksploratora plików (Menu PPM / CLI)

1. Po uruchomieniu aplikacji desktopowej Tauri i zalogowaniu do pokoju sprawdź, czy checkbox **Menu PPM** obok **Autostart** jest zaznaczony (możesz najechać kursorem, aby zobaczyć wykryte integracje systemowe).
2. Zamknij lub zminimalizuj główne okno aplikacji do zasobnika (ważne: pozostaw zalogowaną sesję pokoju).
3. W **Eksploratorze Windows** albo linuksowym menedżerze plików (**Dolphin** na KDE Wayland/X11, **Files/Nautilus** na GNOME, **Nemo**, **Thunar**, **Caja**, **PCManFM(-Qt)**) kliknij PPM na plik `.mp4` / `.png` / `.jpg` i wybierz **Wyślij do Media Share Comms** (w Nautilusie bez `python-nautilus`: *Skrypty -> Wyślij do Media Share Comms*).
4. **Oczekiwany wynik:** okno główne aplikacji NIE powinno się otwierać ani przejmować fokusu; po chwili pojawi się ciche systemowe powiadomienie potwierdzające wysyłkę, a klip trafi do kolejki pokoju.
5. Odznacz **Menu PPM**, aby natychmiast wyczyścić wpisy w systemie, i zaznacz ponownie (lub przetestuj `media-share-comms-client --unregister-context-menu` / `--register-context-menu`).
