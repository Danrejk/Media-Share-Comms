import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { usernameSchema } from "@media-share/shared";
import type { AvatarPhase, UserPublic } from "@media-share/shared";
import { ApiClientError, apiClient } from "../services/apiClient";
import { soundEffects } from "../services/soundEffects";
import { loadDefaultVideoInputId } from "../services/storage";
import {
  AvatarSpeechAnimator,
  sampleWaveformEnergy,
  type SpeechAvatarFrame,
} from "../utils/avatarLipSync";
import { AvatarImage, TalkingAvatar } from "./AvatarImage";
import { LedPip } from "./hardware/LedPip";
import { TactileKey } from "./hardware/TactileKey";

export interface AccountModalProps {
  serverBaseUrl: string;
  token: string;
  user: UserPublic;
  onClose: () => void;
  onUserUpdated: (user: UserPublic) => void;
}

const AVATAR_OUTPUT_SIZE = 256;

const DEMO_SPEECH_WAVEFORM = [
  0.04, 0.05, 0.56, 0.86, 0.44, 0.78, 0.94, 0.68, 0.12, 0.05,
  0.04, 0.62, 0.9, 0.72, 0.34, 0.82, 0.95, 0.7, 0.46, 0.84,
  0.54, 0.14, 0.05, 0.04, 0.7, 0.88, 0.58, 0.22, 0.05, 0.04,
];

const IDLE_FRAME: SpeechAvatarFrame = {
  isOpen: false,
  energy: 0,
  translateY: 0,
  scale: 1,
  rotateDeg: 0,
};

async function canvasToAvatarBlob(
  canvas: HTMLCanvasElement,
): Promise<{ blob: Blob; ext: "webp" | "png" }> {
  const webp = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", 0.9),
  );
  if (webp && webp.type === "image/webp" && webp.size > 0) {
    return { blob: webp, ext: "webp" };
  }
  const png = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (!png) {
    throw new Error("Nie udało się przetworzyć obrazu awatara.");
  }
  return { blob: png, ext: "png" };
}

async function cropImageFileToSquareBlob(
  file: File,
): Promise<{ blob: Blob; ext: "webp" | "png" }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Nie udało się wczytać pliku obrazu."));
      el.src = objectUrl;
    });

    const sw = img.naturalWidth || img.width;
    const sh = img.naturalHeight || img.height;
    const side = Math.min(sw, sh);
    const sx = Math.max(0, (sw - side) / 2);
    const sy = Math.max(0, (sh - side) / 2);

    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_OUTPUT_SIZE;
    canvas.height = AVATAR_OUTPUT_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Brak kontekstu 2D do przygotowania awatara.");
    }
    ctx.drawImage(
      img,
      sx,
      sy,
      side,
      side,
      0,
      0,
      AVATAR_OUTPUT_SIZE,
      AVATAR_OUTPUT_SIZE,
    );
    return canvasToAvatarBlob(canvas);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function captureVideoFrameToSquareBlob(
  video: HTMLVideoElement,
): Promise<{ blob: Blob; ext: "webp" | "png" }> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) {
    throw new Error("Kamera nie jest jeszcze gotowa.");
  }
  const side = Math.min(vw, vh);
  const sx = (vw - side) / 2;
  const sy = (vh - side) / 2;

  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_OUTPUT_SIZE;
  canvas.height = AVATAR_OUTPUT_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Brak kontekstu 2D do zapisu zdjęcia.");
  }
  // Mirror horizontally to match the live selfie preview
  ctx.translate(AVATAR_OUTPUT_SIZE, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(
    video,
    sx,
    sy,
    side,
    side,
    0,
    0,
    AVATAR_OUTPUT_SIZE,
    AVATAR_OUTPUT_SIZE,
  );
  return canvasToAvatarBlob(canvas);
}

function CameraIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M2.2 5.2C2.2 4.54 2.74 4 3.4 4H5L6.1 2.6H9.9L11 4H12.6C13.26 4 13.8 4.54 13.8 5.2V11.8C13.8 12.46 13.26 13 12.6 13H3.4C2.74 13 2.2 12.46 2.2 11.8V5.2Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8.4" r="2.4" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

export function AccountModal({
  serverBaseUrl,
  token,
  user,
  onClose,
  onUserUpdated,
}: AccountModalProps) {
  const [username, setUsername] = useState(user.username);
  const [savingUsername, setSavingUsername] = useState(false);
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [usernameNotice, setUsernameNotice] = useState<string | null>(null);

  const [busyPhase, setBusyPhase] = useState<AvatarPhase | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [avatarNotice, setAvatarNotice] = useState<string | null>(null);

  // Built-in camera capture state
  const [cameraPhase, setCameraPhase] = useState<AvatarPhase | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const closedFileInputRef = useRef<HTMLInputElement | null>(null);
  const openFileInputRef = useRef<HTMLInputElement | null>(null);

  // Live talking preview simulator
  const [testingTalk, setTestingTalk] = useState(false);
  const [previewFrame, setPreviewFrame] = useState<SpeechAvatarFrame>(IDLE_FRAME);
  const animatorRef = useRef(new AvatarSpeechAnimator());

  useEffect(() => {
    setUsername(user.username);
  }, [user.username]);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraReady(false);
  }, []);

  useEffect(() => {
    if (!cameraPhase) {
      stopCamera();
      return;
    }

    let cancelled = false;
    setCameraError(null);
    setCameraReady(false);

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraError("Ta przeglądarka/środowisko nie obsługuje dostępu do kamery.");
      return;
    }

    const videoDeviceId = loadDefaultVideoInputId();
    void navigator.mediaDevices
      .getUserMedia({
        video: {
          ...(videoDeviceId ? { deviceId: { ideal: videoDeviceId } } : {}),
          facingMode: "user",
          width: { ideal: 512 },
          height: { ideal: 512 },
        },
        audio: false,
      })
      .then((stream) => {
        if (cancelled) {
          for (const track of stream.getTracks()) {
            track.stop();
          }
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => undefined);
        }
        setCameraReady(true);
      })
      .catch((err: unknown) => {
        if (cancelled) {
          return;
        }
        const msg =
          err instanceof Error && err.name === "NotAllowedError"
            ? "Odmówiono dostępu do kamery. Sprawdź uprawnienia systemu."
            : "Nie udało się uruchomić kamery.";
        setCameraError(msg);
      });

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [cameraPhase, stopCamera]);

  useEffect(() => {
    if (!testingTalk) {
      setPreviewFrame(animatorRef.current.reset(performance.now()));
      return;
    }
    let rafId: number | null = null;
    const startMs = performance.now();
    animatorRef.current.reset(startMs);

    const tick = (now: number) => {
      const progress = ((now - startMs) % 3400) / 3400;
      const level = sampleWaveformEnergy(DEMO_SPEECH_WAVEFORM, progress);
      setPreviewFrame(animatorRef.current.step(level, now, true));
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      setPreviewFrame(IDLE_FRAME);
    };
  }, [testingTalk]);

  async function handleSaveUsername(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setUsernameError(null);
    setUsernameNotice(null);

    const trimmed = username.trim();
    if (trimmed === user.username) {
      setUsernameNotice("Login nie uległ zmianie.");
      return;
    }

    const parsed = usernameSchema.safeParse(trimmed);
    if (!parsed.success) {
      soundEffects.playError();
      setUsernameError(
        parsed.error.issues[0]?.message ?? "Nieprawidłowy format loginu.",
      );
      return;
    }

    setSavingUsername(true);
    try {
      const res = await apiClient.updateAccountProfile(
        serverBaseUrl,
        token,
        parsed.data,
      );
      soundEffects.playSuccess();
      onUserUpdated(res.user);
      setUsernameNotice("Zapisano nowy login.");
    } catch (err) {
      soundEffects.playError();
      if (err instanceof ApiClientError && err.code === "USERNAME_TAKEN") {
        setUsernameError("Ten login jest już zajęty przez inne konto.");
      } else {
        setUsernameError(
          err instanceof ApiClientError
            ? err.message
            : "Nie udało się zmienić loginu.",
        );
      }
    } finally {
      setSavingUsername(false);
    }
  }

  async function uploadPhaseBlob(
    phase: AvatarPhase,
    blob: Blob,
    ext: "webp" | "png",
  ) {
    setAvatarError(null);
    setAvatarNotice(null);
    setBusyPhase(phase);
    try {
      const res = await apiClient.uploadAccountAvatar(
        serverBaseUrl,
        token,
        phase,
        blob,
        `avatar-${phase}.${ext}`,
      );
      soundEffects.playSuccess();
      onUserUpdated(res.user);
      setAvatarNotice(
        phase === "closed"
          ? "Zapisano awatar (zamknięta buzia)."
          : "Zapisano awatar (otwarta buzia).",
      );
    } catch (err) {
      soundEffects.playError();
      setAvatarError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się zapisać awatara.",
      );
    } finally {
      setBusyPhase(null);
    }
  }

  async function handleFileSelected(
    phase: AvatarPhase,
    event: ChangeEvent<HTMLInputElement>,
  ) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    setAvatarError(null);
    setAvatarNotice(null);
    setBusyPhase(phase);
    try {
      const { blob, ext } = await cropImageFileToSquareBlob(file);
      await uploadPhaseBlob(phase, blob, ext);
    } catch (err) {
      soundEffects.playError();
      setAvatarError(
        err instanceof Error
          ? err.message
          : "Nie udało się przetworzyć pliku obrazu.",
      );
      setBusyPhase(null);
    }
  }

  async function handleResetAvatar(phase: AvatarPhase) {
    setAvatarError(null);
    setAvatarNotice(null);
    setBusyPhase(phase);
    try {
      const res = await apiClient.deleteAccountAvatar(
        serverBaseUrl,
        token,
        phase,
      );
      soundEffects.playSuccess();
      onUserUpdated(res.user);
      setAvatarNotice(
        phase === "closed"
          ? "Przywrócono domyślny awatar (zamknięta buzia)."
          : "Przywrócono domyślny awatar (otwarta buzia).",
      );
    } catch (err) {
      soundEffects.playError();
      setAvatarError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się zresetować awatara.",
      );
    } finally {
      setBusyPhase(null);
    }
  }

  async function handleCapturePhoto() {
    if (!cameraPhase || !videoRef.current) {
      return;
    }
    setAvatarError(null);
    setAvatarNotice(null);
    try {
      const { blob, ext } = await captureVideoFrameToSquareBlob(videoRef.current);
      await uploadPhaseBlob(cameraPhase, blob, ext);
    } catch (err) {
      soundEffects.playError();
      setAvatarError(
        err instanceof Error
          ? err.message
          : "Nie udało się zapisać zdjęcia z kamery.",
      );
    }
  }

  const renderPhaseCard = (phase: AvatarPhase, title: string) => {
    const rawUrl =
      phase === "closed" ? user.avatarClosedUrl : user.avatarOpenUrl;
    const hasCustom = Boolean(rawUrl);
    const isBusy = busyPhase === phase;
    const inputRef =
      phase === "closed" ? closedFileInputRef : openFileInputRef;

    return (
      <div
        className="hw-recessed"
        style={{
          flex: 1,
          minWidth: 0,
          padding: 8,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 7,
          backgroundColor: "#0e1210",
        }}
      >
        <span
          className="hw-silkscreen"
          style={{ fontSize: 9, color: "#ffd27d", textAlign: "center" }}
        >
          {title}
        </span>
        <div
          style={{
            width: 88,
            height: 88,
            borderRadius: 3,
            overflow: "hidden",
            border: "1px solid rgba(245, 166, 35, 0.45)",
            backgroundColor: "#090c0a",
          }}
        >
          <AvatarImage
            src={rawUrl}
            phase={phase}
            alt={title}
            size={88}
            serverBaseUrl={serverBaseUrl}
            token={token}
          />
        </div>

        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          style={{ display: "none" }}
          onChange={(e) => void handleFileSelected(phase, e)}
        />

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
            width: "100%",
          }}
        >
          <TactileKey
            type="button"
            disabled={isBusy}
            onClick={() => inputRef.current?.click()}
            style={{
              minHeight: 24,
              padding: "0 7px",
              fontSize: 9.5,
              flex: 1,
            }}
          >
            {isBusy ? "..." : "Plik"}
          </TactileKey>

          <TactileKey
            type="button"
            disabled={isBusy}
            onClick={() => {
              setTestingTalk(false);
              setCameraPhase(phase);
            }}
            style={{
              minHeight: 24,
              minWidth: 28,
              padding: "0 6px",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
            aria-label={`Zrób zdjęcie z kamery (${title})`}
            title={`Zrób zdjęcie z kamery (${title})`}
          >
            <CameraIcon />
          </TactileKey>

          <TactileKey
            type="button"
            disabled={isBusy || !hasCustom}
            onClick={() => void handleResetAvatar(phase)}
            style={{
              minHeight: 24,
              minWidth: 24,
              padding: "0 5px",
              fontSize: 10,
            }}
            aria-label={`Przywróć domyślny (${title})`}
            title="Przywróć domyślny"
          >
            ↺
          </TactileKey>
        </div>
      </div>
    );
  };

  return (
    <div
      className="hw-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Konto i awatar"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="hw-modal-card">
        <div className="hw-modal-header" data-tauri-drag-region>
          <span className="hw-modal-title" data-tauri-drag-region>
            <LedPip state="amber" />
            <span
              className="hw-silkscreen"
              data-tauri-drag-region
              style={{ fontSize: 10, color: "#d6dce2" }}
            >
              Konto i awatar
            </span>
          </span>
          <TactileKey
            type="button"
            onClick={onClose}
            style={{ minHeight: 24, minWidth: 24, padding: "0 6px", fontSize: 11 }}
            aria-label="Zamknij"
          >
            ×
          </TactileKey>
        </div>

        <div className="hw-modal-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {/* 1. Username change */}
          <form
            onSubmit={(e) => void handleSaveUsername(e)}
            style={{ display: "flex", flexDirection: "column", gap: 6 }}
          >
            <label className="hw-field-label" style={{ gap: 4 }}>
              <span>Login / nazwa konta (3–24 znaków)</span>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  type="text"
                  className="hw-input"
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    setUsernameError(null);
                    setUsernameNotice(null);
                  }}
                  minLength={3}
                  maxLength={24}
                  pattern="[a-zA-Z0-9_-]+"
                  required
                  style={{ flex: 1, minWidth: 0 }}
                />
                <TactileKey
                  type="submit"
                  variant="primary"
                  disabled={savingUsername || username.trim() === user.username}
                  style={{ minHeight: 30, padding: "0 10px", fontSize: 10, flexShrink: 0 }}
                >
                  {savingUsername ? "..." : "Zapisz"}
                </TactileKey>
              </div>
            </label>
            {usernameError && (
              <div style={{ color: "#ff8f87", fontSize: 10.5 }}>{usernameError}</div>
            )}
            {usernameNotice && (
              <div style={{ color: "#8ee6a8", fontSize: 10.5 }}>{usernameNotice}</div>
            )}
          </form>

          {/* 2. Dual-phase Avatars (switches cleanly to Camera view without scrolling) */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {!cameraPhase && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                }}
              >
                <span className="hw-silkscreen" style={{ fontSize: 9, color: "#9da5ae" }}>
                  Awatar
                </span>
                <TactileKey
                  type="button"
                  variant={testingTalk ? "primary" : "default"}
                  onClick={() => setTestingTalk((prev) => !prev)}
                  style={{ minHeight: 22, padding: "0 8px", fontSize: 9.5 }}
                >
                  {testingTalk ? "❚❚ Stop" : "▶ Test"}
                </TactileKey>
              </div>
            )}

            {cameraPhase ? (
              <div
                className="hw-recessed"
                style={{
                  padding: 8,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  backgroundColor: "#0a0e0c",
                  borderColor: "rgba(245, 166, 35, 0.55)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                  }}
                >
                  <div style={{ display: "flex", gap: 4 }}>
                    <TactileKey
                      type="button"
                      variant={cameraPhase === "closed" ? "primary" : "default"}
                      onClick={() => setCameraPhase("closed")}
                      style={{ minHeight: 22, padding: "0 8px", fontSize: 9 }}
                    >
                      Zamknięta
                    </TactileKey>
                    <TactileKey
                      type="button"
                      variant={cameraPhase === "open" ? "primary" : "default"}
                      onClick={() => setCameraPhase("open")}
                      style={{ minHeight: 22, padding: "0 8px", fontSize: 9 }}
                    >
                      Otwarta
                    </TactileKey>
                  </div>
                  <TactileKey
                    type="button"
                    onClick={() => setCameraPhase(null)}
                    style={{ minHeight: 22, padding: "0 8px", fontSize: 9.5 }}
                    aria-label="Wróć do awatarów"
                  >
                    Wróć
                  </TactileKey>
                </div>

                {cameraError ? (
                  <div style={{ color: "#ff8f87", fontSize: 10.5 }}>{cameraError}</div>
                ) : (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        width: 156,
                        height: 156,
                        borderRadius: 3,
                        overflow: "hidden",
                        border: "1px solid rgba(245, 166, 35, 0.55)",
                        backgroundColor: "#050706",
                        position: "relative",
                      }}
                    >
                      <video
                        ref={videoRef}
                        autoPlay
                        playsInline
                        muted
                        style={{
                          width: "100%",
                          height: "100%",
                          objectFit: "cover",
                          transform: "scaleX(-1)",
                          display: "block",
                        }}
                      />
                    </div>
                    <TactileKey
                      type="button"
                      variant="primary"
                      disabled={!cameraReady || busyPhase !== null}
                      onClick={() => void handleCapturePhoto()}
                      style={{ minHeight: 28, padding: "0 14px", fontSize: 10 }}
                    >
                      {busyPhase
                        ? "Zapisywanie..."
                        : cameraPhase === "closed"
                          ? "Zrób zdjęcie (zamknięta)"
                          : "Zrób zdjęcie (otwarta)"}
                    </TactileKey>
                  </div>
                )}
              </div>
            ) : testingTalk ? (
              <div
                className="hw-recessed"
                style={{
                  padding: 10,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 8,
                  backgroundColor: "#0c100d",
                }}
              >
                <TalkingAvatar
                  closedUrl={user.avatarClosedUrl}
                  openUrl={user.avatarOpenUrl}
                  alt={user.username}
                  frame={previewFrame}
                  serverBaseUrl={serverBaseUrl}
                  token={token}
                  style={{
                    width: 112,
                    height: 112,
                    borderRadius: 3,
                    border: "1px solid rgba(245, 166, 35, 0.5)",
                    flexShrink: 0,
                  }}
                />
                <span className="hw-lcd-dim" style={{ fontSize: 10 }}>
                  Podgląd mówienia — {user.username}
                </span>
              </div>
            ) : (
              <div style={{ display: "flex", gap: 8 }}>
                {renderPhaseCard("closed", "Zamknięta")}
                {renderPhaseCard("open", "Otwarta")}
              </div>
            )}

            {avatarError && (
              <div style={{ color: "#ff8f87", fontSize: 10.5 }}>{avatarError}</div>
            )}
            {avatarNotice && (
              <div style={{ color: "#8ee6a8", fontSize: 10.5 }}>{avatarNotice}</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
