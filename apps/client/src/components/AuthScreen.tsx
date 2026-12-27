import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { loginRequestSchema, registerRequestSchema } from "@media-share/shared";
import type {
  AuthResponse,
  LoginRequest,
  RegisterRequest,
} from "@media-share/shared";
import {
  ApiClientError,
  apiClient,
  isServerUnavailableError,
} from "../services/apiClient";
import { soundEffects } from "../services/soundEffects";
import { ServerWaiter } from "../services/serverWaiter";
import type { ServerWaiterState } from "../services/serverWaiter";
import {
  clearSavedCredentials,
  loadRememberCredentials,
  loadSavedCredentials,
  normalizeServerBaseUrl,
  saveRememberCredentials,
  saveSavedCredentials,
} from "../services/storage";
import { CLIENT_VERSION_DISPLAY } from "../utils/mediaLimits";
import { LedPip } from "./hardware/LedPip";
import { TactileKey } from "./hardware/TactileKey";

function isTauriEnvironment(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function handleWindowMinimize(): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().minimize();
  } catch {
    // Gracefully no-op outside Tauri or if window action is unavailable.
  }
}

async function handleWindowClose(): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  } catch {
    // Gracefully no-op outside Tauri or if window action is unavailable.
  }
}

export type StartupAuthState =
  | { status: "idle" }
  | { status: "checking"; serverUrl: string; message: string }
  | {
      status: "waiting";
      serverUrl: string;
      attempt: number;
      checking: boolean;
      nextRetryAtMs: number | null;
      message: string;
    };

interface AuthScreenProps {
  initialServerUrl: string;
  startupAuthState: StartupAuthState;
  sessionMessage: string | null;
  onCancelStartupWait: () => void;
  onRetryStartupNow: () => void;
  onAuthenticated: (serverUrl: string, auth: AuthResponse) => void;
}

type AuthTab = "login" | "register";

type PendingAuthAttempt =
  | { kind: "login"; serverUrl: string; payload: LoginRequest }
  | { kind: "register"; serverUrl: string; payload: RegisterRequest };

function formatRemainingSeconds(nextRetryAtMs: number | null, nowMs: number): number | null {
  if (nextRetryAtMs === null) {
    return null;
  }
  return Math.max(0, Math.ceil((nextRetryAtMs - nowMs) / 1000));
}

export function AuthScreen({
  initialServerUrl,
  startupAuthState,
  sessionMessage,
  onCancelStartupWait,
  onRetryStartupNow,
  onAuthenticated,
}: AuthScreenProps) {
  const [tab, setTab] = useState<AuthTab>("login");
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [username, setUsername] = useState(
    () => loadSavedCredentials(initialServerUrl)?.username ?? "",
  );
  const [password, setPassword] = useState(
    () => loadSavedCredentials(initialServerUrl)?.password ?? "",
  );
  const [rememberCredentials, setRememberCredentials] = useState<boolean>(() =>
    loadRememberCredentials(),
  );
  const [serverPassword, setServerPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [pendingAttempt, setPendingAttempt] = useState<PendingAuthAttempt | null>(null);
  const [manualWaitState, setManualWaitState] = useState<ServerWaiterState | null>(null);
  const manualWaiterRef = useRef<ServerWaiter | null>(null);
  const lastAutofilledServerRef = useRef<string | null>(initialServerUrl);

  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeWait =
    startupAuthState.status === "waiting"
      ? {
          kind: "startup" as const,
          serverUrl: startupAuthState.serverUrl,
          attempt: startupAuthState.attempt,
          checking: startupAuthState.checking,
          nextRetryAtMs: startupAuthState.nextRetryAtMs,
          message: startupAuthState.message,
        }
      : pendingAttempt && manualWaitState
        ? {
            kind: "manual" as const,
            serverUrl: pendingAttempt.serverUrl,
            attempt: manualWaitState.attempt,
            checking: manualWaitState.checking,
            nextRetryAtMs: manualWaitState.nextRetryAtMs,
            message:
              pendingAttempt.kind === "login"
                ? "Serwer jest niedostępny. Czekamy na jego uruchomienie i zalogujemy Cię automatycznie."
                : "Serwer jest niedostępny. Czekamy na jego uruchomienie i utworzymy konto automatycznie.",
          }
        : null;

  const isCheckingStartup = startupAuthState.status === "checking";

  // Countdown tick while waiting for server.
  useEffect(() => {
    if (!activeWait || activeWait.checking || activeWait.nextRetryAtMs === null) {
      return;
    }
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => window.clearInterval(id);
  }, [activeWait?.checking, activeWait?.nextRetryAtMs, activeWait !== null]);

  // Cleanup manual waiter on unmount.
  useEffect(() => {
    return () => {
      manualWaiterRef.current?.stop();
      manualWaiterRef.current = null;
    };
  }, []);

  function stopManualWaiter() {
    manualWaiterRef.current?.stop();
    manualWaiterRef.current = null;
    setPendingAttempt(null);
    setManualWaitState(null);
  }

  function persistCredentialsIfEnabled(
    normalizedUrl: string,
    creds: { username: string; password: string },
  ) {
    if (rememberCredentials) {
      saveSavedCredentials(normalizedUrl, creds);
    } else {
      clearSavedCredentials(normalizedUrl);
    }
  }

  function startManualWait(attempt: PendingAuthAttempt) {
    manualWaiterRef.current?.stop();
    setPendingAttempt(attempt);
    setError(null);

    const waiter = new ServerWaiter({
      serverUrl: attempt.serverUrl,
      onStatusChange: (state) => {
        setManualWaitState(state);
      },
      onServerReady: async () => {
        try {
          const result =
            attempt.kind === "login"
              ? await apiClient.login(attempt.serverUrl, attempt.payload)
              : await apiClient.register(attempt.serverUrl, attempt.payload);
          persistCredentialsIfEnabled(attempt.serverUrl, {
            username: attempt.payload.username,
            password: attempt.payload.password,
          });
          stopManualWaiter();
          soundEffects.playSuccess();
          onAuthenticated(attempt.serverUrl, result);
        } catch (err) {
          if (isServerUnavailableError(err)) {
            startManualWait(attempt);
            return;
          }
          stopManualWaiter();
          soundEffects.playError();
          if (err instanceof ApiClientError) {
            setError(err.message);
          } else {
            setError(
              attempt.kind === "login"
                ? "Nie udało się zalogować."
                : "Rejestracja nie powiodła się.",
            );
          }
        }
      },
    });

    manualWaiterRef.current = waiter;
    waiter.start();
  }

  function handleServerUrlChange(nextValue: string) {
    setServerUrl(nextValue);
    try {
      const normalized = normalizeServerBaseUrl(nextValue);
      if (normalized !== lastAutofilledServerRef.current) {
        const saved = loadSavedCredentials(normalized);
        if (saved) {
          lastAutofilledServerRef.current = normalized;
          setUsername(saved.username);
          setPassword(saved.password);
        }
      }
    } catch {
      // Incomplete URL while typing; ignore.
    }
  }

  function handleRememberChange(checked: boolean) {
    setRememberCredentials(checked);
    saveRememberCredentials(checked);
    if (!checked) {
      try {
        const normalized = normalizeServerBaseUrl(serverUrl);
        clearSavedCredentials(normalized);
      } catch {
        // Ignore invalid URL while typing.
      }
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeServerBaseUrl(serverUrl);
    } catch (err) {
      soundEffects.playError();
      setError(err instanceof Error ? err.message : "Nieprawidłowy adres serwera.");
      return;
    }

    if (tab === "login") {
      const check = loginRequestSchema.safeParse({
        username: username.trim(),
        password,
      });
      if (!check.success) {
        soundEffects.playError();
        setError(check.error.issues[0]?.message ?? "Sprawdź login i hasło.");
        return;
      }

      setSubmitting(true);
      try {
        const result = await apiClient.login(normalizedUrl, check.data);
        persistCredentialsIfEnabled(normalizedUrl, {
          username: check.data.username,
          password: check.data.password,
        });
        soundEffects.playSuccess();
        onAuthenticated(normalizedUrl, result);
      } catch (err) {
        if (isServerUnavailableError(err)) {
          startManualWait({
            kind: "login",
            serverUrl: normalizedUrl,
            payload: check.data,
          });
          return;
        }
        soundEffects.playError();
        if (err instanceof ApiClientError) {
          setError(err.message);
        } else {
          setError("Nie udało się zalogować.");
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const check = registerRequestSchema.safeParse({
      username: username.trim(),
      password,
      serverPassword,
    });
    if (!check.success) {
      soundEffects.playError();
      setError(check.error.issues[0]?.message ?? "Sprawdź pola rejestracji.");
      return;
    }

    setSubmitting(true);
    try {
      const result = await apiClient.register(normalizedUrl, check.data);
      persistCredentialsIfEnabled(normalizedUrl, {
        username: check.data.username,
        password: check.data.password,
      });
      soundEffects.playSuccess();
      onAuthenticated(normalizedUrl, result);
    } catch (err) {
      if (isServerUnavailableError(err)) {
        startManualWait({
          kind: "register",
          serverUrl: normalizedUrl,
          payload: check.data,
        });
        return;
      }
      soundEffects.playError();
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError("Rejestracja nie powiodła się.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  const remainingSec = activeWait
    ? formatRemainingSeconds(activeWait.nextRetryAtMs, nowMs)
    : null;

  return (
    <main className="hw-auth-viewport" data-window="main">
      <section
        className="hw-auth-chassis hw-lcd-scroll"
        aria-label="Logowanie do Media Share Comms"
      >
        <header className="hw-auth-top-strip" data-tauri-drag-region>
          <span
            data-tauri-drag-region
            style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
          >
            <LedPip
              state="amber"
              pulse={submitting || isCheckingStartup || activeWait !== null}
              label="Status połączenia"
            />
            <span
              data-tauri-drag-region
              className="hw-silkscreen"
              style={{ color: "#d6dce2", fontSize: 10.5, letterSpacing: "0.14em" }}
            >
              MEDIA SHARE
            </span>
            <span className="hw-badge" data-tauri-drag-region>
              {CLIENT_VERSION_DISPLAY}
            </span>
          </span>

          <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
            <TactileKey
              type="button"
              variant="default"
              onClick={() => void handleWindowMinimize()}
              style={{
                minHeight: 24,
                minWidth: 24,
                padding: "0 6px",
                fontSize: 11,
                lineHeight: 1,
              }}
              aria-label="Minimalizuj okno"
              title="Minimalizuj"
            >
              _
            </TactileKey>
            <TactileKey
              type="button"
              variant="danger"
              onClick={() => void handleWindowClose()}
              style={{
                minHeight: 24,
                minWidth: 24,
                padding: "0 6px",
                fontSize: 12,
                lineHeight: 1,
              }}
              aria-label="Zamknij okno"
              title="Zamknij"
            >
              ×
            </TactileKey>
          </div>
        </header>

        <hr className="hw-seam" />

        <div className="hw-auth-body">
          {isCheckingStartup ? (
            <div
              className="hw-info-box"
              style={{ display: "flex", alignItems: "center", gap: 8 }}
            >
              <LedPip state="amber" pulse />
              <span>{startupAuthState.message}</span>
            </div>
          ) : activeWait ? (
            <div
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
              role="status"
              aria-live="polite"
            >
              <div
                className="hw-info-box"
                style={{ display: "flex", flexDirection: "column", gap: 6 }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <LedPip state="amber" pulse />
                  <strong>Oczekiwanie na serwer…</strong>
                </div>
                <div>{activeWait.message}</div>
                <div
                  style={{
                    fontSize: 11.5,
                    opacity: 0.85,
                    wordBreak: "break-all",
                  }}
                >
                  Serwer: <code>{activeWait.serverUrl}</code>
                </div>
                <div style={{ fontSize: 11.5, opacity: 0.85 }}>
                  {activeWait.checking
                    ? `Sprawdzanie dostępności serwera… (próba #${Math.max(1, activeWait.attempt)})`
                    : remainingSec !== null
                      ? `Następna próba za ${remainingSec} s${activeWait.attempt > 0 ? ` (próba #${activeWait.attempt})` : ""}`
                      : "Przygotowywanie kolejnej próby…"}
                </div>
              </div>

              <div style={{ display: "flex", gap: 8 }}>
                <TactileKey
                  type="button"
                  variant="primary"
                  disabled={activeWait.checking}
                  style={{ flex: 1, minHeight: 34 }}
                  onClick={() => {
                    soundEffects.playClick();
                    if (activeWait.kind === "startup") {
                      onRetryStartupNow();
                    } else {
                      manualWaiterRef.current?.retryNow();
                    }
                  }}
                >
                  {activeWait.checking ? "Sprawdzanie..." : "Spróbuj teraz"}
                </TactileKey>
                <TactileKey
                  type="button"
                  variant="default"
                  style={{ flex: 1, minHeight: 34 }}
                  onClick={() => {
                    soundEffects.playClick();
                    if (activeWait.kind === "startup") {
                      onCancelStartupWait();
                    } else {
                      stopManualWaiter();
                    }
                  }}
                >
                  Anuluj / Zmień serwer
                </TactileKey>
              </div>
            </div>
          ) : (
            <>
              {sessionMessage && <div className="hw-info-box">{sessionMessage}</div>}

              <div className="hw-auth-tabs" role="tablist">
                <TactileKey
                  type="button"
                  role="tab"
                  aria-selected={tab === "login"}
                  active={tab === "login"}
                  led={tab === "login" ? "amber" : "off"}
                  onClick={() => {
                    soundEffects.playClick();
                    setTab("login");
                    setError(null);
                  }}
                >
                  Logowanie
                </TactileKey>
                <TactileKey
                  type="button"
                  role="tab"
                  aria-selected={tab === "register"}
                  active={tab === "register"}
                  led={tab === "register" ? "amber" : "off"}
                  onClick={() => {
                    soundEffects.playClick();
                    setTab("register");
                    setError(null);
                  }}
                >
                  Rejestracja
                </TactileKey>
              </div>

              <form
                onSubmit={(e) => void handleSubmit(e)}
                style={{ display: "flex", flexDirection: "column", gap: 10 }}
              >
                <label className="hw-field-label">
                  Adres serwera
                  <input
                    type="text"
                    className="hw-input"
                    value={serverUrl}
                    onChange={(e) => handleServerUrlChange(e.target.value)}
                    placeholder="http://localhost:3000"
                    autoComplete="url"
                    required
                  />
                </label>

                <label className="hw-field-label">
                  Nazwa użytkownika (3–24 znaki)
                  <input
                    type="text"
                    className="hw-input"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="np. Operator01"
                    autoComplete="username"
                    minLength={3}
                    maxLength={24}
                    required
                  />
                </label>

                <label className="hw-field-label">
                  Hasło konta (min. 8 znaków)
                  <input
                    type="password"
                    className="hw-input"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    autoComplete={tab === "login" ? "current-password" : "new-password"}
                    minLength={8}
                    maxLength={128}
                    required
                  />
                </label>

                {tab === "register" && (
                  <label className="hw-field-label">
                    Hasło dołączenia do serwera
                    <input
                      type="password"
                      className="hw-input"
                      value={serverPassword}
                      onChange={(e) => setServerPassword(e.target.value)}
                      placeholder="Hasło ustalone przez administratora"
                      minLength={4}
                      maxLength={128}
                      required
                    />
                  </label>
                )}

                <label
                  className="hw-field-label"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    cursor: "pointer",
                    fontSize: 12,
                    userSelect: "none",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={rememberCredentials}
                    onChange={(e) => handleRememberChange(e.target.checked)}
                  />
                  <span>Zapamiętaj login i hasło lokalnie</span>
                </label>

                {error && (
                  <div className="hw-error-box" role="alert">
                    {error}
                  </div>
                )}

                <TactileKey
                  type="submit"
                  variant="primary"
                  disabled={submitting}
                  style={{ width: "100%", marginTop: 4, minHeight: 36 }}
                >
                  {submitting
                    ? "Łączenie..."
                    : tab === "login"
                      ? "Zaloguj się i połącz"
                      : "Utwórz konto i dołącz"}
                </TactileKey>
              </form>
            </>
          )}
        </div>
      </section>
    </main>
  );
}
