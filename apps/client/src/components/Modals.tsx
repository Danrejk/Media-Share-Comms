import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  MIN_ROOM_CLIP_LIMIT_SEC,
  MIN_ROOM_VOICE_LIMIT_SEC,
  changeServerPasswordRequestSchema,
  createRoomRequestSchema,
  isRadioMapRoom,
  updateRoomSettingsRequestSchema,
} from "@media-share/shared";
import type {
  RadioStation,
  RoomKind,
  RoomSummary,
  UpdateRoomSettingsRequest,
} from "@media-share/shared";
import { ApiClientError, apiClient } from "../services/apiClient";
import { nativeBridge } from "../services/nativeBridge";
import type { UpdaterProgressEvent } from "../services/nativeBridge";
import { radioPlayer } from "../services/radioPlayer";
import { soundEffects } from "../services/soundEffects";
import { LedPip } from "./hardware/LedPip";
import { TactileKey } from "./hardware/TactileKey";
import { RadioStationPicker } from "./RadioStationPicker";
import { PlayIcon, RadioSignalIcon, StopIcon } from "./hardware/RadioIcons";

/* ==========================================================================
   1. Create Room Modal
   ========================================================================== */

interface CreateRoomModalProps {
  serverBaseUrl: string;
  token: string;
  initialKind?: RoomKind;
  onClose: () => void;
  onCreated: (room: RoomSummary, roomPassword?: string) => void;
}

export function CreateRoomModal({
  serverBaseUrl,
  token,
  initialKind = "standard",
  onClose,
  onCreated,
}: CreateRoomModalProps) {
  const [kind, setKind] = useState<RoomKind>(initialKind);
  const [step, setStep] = useState<1 | 2>(1);
  const [radioStation, setRadioStation] = useState<RadioStation | null>(null);
  const [nameTouched, setNameTouched] = useState(false);
  const [name, setName] = useState("");
  const [isPrivate, setIsPrivate] = useState(false);
  const [password, setPassword] = useState("");
  const [maxClipSec, setMaxClipSec] = useState(MAX_VIDEO_DURATION_SEC);
  const [maxVoiceSec, setMaxVoiceSec] = useState(MAX_VOICE_DURATION_SEC);
  const [fifoQueue, setFifoQueue] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewStatus, setPreviewStatus] = useState<string>("idle");

  useEffect(() => {
    const unsub = radioPlayer.subscribe((snap) => {
      setPreviewUrl(snap.previewUrl);
      setPreviewStatus(snap.previewStatus);
    });
    return () => {
      unsub();
      radioPlayer.stopPreview();
      void nativeBridge.closeRadioMapOverlay();
    };
  }, []);

  const handleClose = () => {
    radioPlayer.stopPreview();
    void nativeBridge.closeRadioMapOverlay();
    onClose();
  };

  const handleSwitchKind = (nextKind: RoomKind) => {
    setKind(nextKind);
    setStep(1);
    setError(null);
    if (nextKind !== "radio") {
      radioPlayer.stopPreview();
      void nativeBridge.closeRadioMapOverlay();
    }
  };

  const handleNextStep = () => {
    if (!radioStation) {
      soundEffects.playError();
      setError("Wybierz stację radiową, aby przejść dalej.");
      return;
    }
    setError(null);
    void nativeBridge.closeRadioMapOverlay();
    if (!nameTouched || name.trim().length === 0) {
      setName(radioStation.name.slice(0, 48));
    }
    setStep(2);
  };

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (kind === "radio" && step === 1) {
      handleNextStep();
      return;
    }

    if (kind === "radio" && !radioStation) {
      soundEffects.playError();
      setError("Wybierz stację radiową dla tego kanału.");
      return;
    }

    const payload = {
      name: name.trim(),
      maxClipSec,
      maxVoiceSec,
      fifoQueue,
      kind,
      radioStation: kind === "radio" ? radioStation : undefined,
      password: isPrivate ? password : undefined,
    };

    const parsed = createRoomRequestSchema.safeParse(payload);
    if (!parsed.success) {
      soundEffects.playError();
      setError(parsed.error.issues[0]?.message ?? "Sprawdź dane kanału.");
      return;
    }

    setSubmitting(true);
    try {
      const response = await apiClient.createRoom(serverBaseUrl, token, parsed.data);
      soundEffects.playSuccess();
      radioPlayer.stopPreview();
      void nativeBridge.closeRadioMapOverlay();
      onCreated(response.room, isPrivate ? password : undefined);
    } catch (err) {
      soundEffects.playError();
      setError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się utworzyć kanału.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const isRadioStep1 = kind === "radio" && step === 1;
  const isRadioStep2 = kind === "radio" && step === 2;
  const isPreviewingSelected =
    Boolean(radioStation) && previewUrl === radioStation?.streamUrl;

  const headerSubtitle =
    kind === "radio"
      ? step === 1
        ? "1/2 · Wybierz stację"
        : "2/2 · Konfiguracja"
      : null;

  return (
    <div className="hw-modal-backdrop" role="dialog" aria-modal="true" aria-label="Nowy kanał">
      <div className={`hw-modal-card${isRadioStep1 ? " hw-modal-card--tall" : ""}`}>
        <div className="hw-modal-header" data-tauri-drag-region>
          <span className="hw-modal-title" data-tauri-drag-region>
            <LedPip state={kind === "radio" ? "green" : "amber"} />
            <span className="hw-silkscreen" data-tauri-drag-region style={{ fontSize: 10, color: "#d6dce2" }}>
              Utwórz nowy kanał
            </span>
            {headerSubtitle && (
              <span
                data-tauri-drag-region
                style={{
                  fontSize: 9,
                  color: "#86efac",
                  padding: "1px 5px",
                  borderRadius: 3,
                  border: "1px solid rgba(56, 217, 119, 0.35)",
                  backgroundColor: "rgba(56, 217, 119, 0.1)",
                  flexShrink: 0,
                }}
              >
                {headerSubtitle}
              </span>
            )}
          </span>
          <TactileKey
            type="button"
            onClick={handleClose}
            style={{ minHeight: 24, minWidth: 24, padding: "0 6px", fontSize: 11 }}
            aria-label="Zamknij"
          >
            ×
          </TactileKey>
        </div>

        <form className="hw-modal-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className={`hw-modal-body${isRadioStep1 ? " hw-modal-body--fill" : " hw-lcd-scroll"}`}>
            {/* Kind switcher on step 1 / standard */}
            {!isRadioStep2 && (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  onClick={() => handleSwitchKind("standard")}
                  style={{
                    padding: "6px 8px",
                    borderRadius: 3,
                    fontSize: 10.5,
                    fontFamily: "var(--hw-font-mono)",
                    fontWeight: 700,
                    cursor: "pointer",
                    backgroundColor:
                      kind === "standard"
                        ? "rgba(245, 166, 35, 0.2)"
                        : "rgba(255, 255, 255, 0.04)",
                    border:
                      kind === "standard"
                        ? "1px solid rgba(245, 166, 35, 0.65)"
                        : "1px solid rgba(255, 255, 255, 0.12)",
                    color: kind === "standard" ? "#ffd27d" : "#9aa2ab",
                  }}
                >
                  Kanał zwykły
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchKind("radio")}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 5,
                    padding: "6px 8px",
                    borderRadius: 3,
                    fontSize: 10.5,
                    fontFamily: "var(--hw-font-mono)",
                    fontWeight: 700,
                    cursor: "pointer",
                    backgroundColor:
                      kind === "radio"
                        ? "rgba(56, 217, 119, 0.2)"
                        : "rgba(255, 255, 255, 0.04)",
                    border:
                      kind === "radio"
                        ? "1px solid rgba(56, 217, 119, 0.65)"
                        : "1px solid rgba(255, 255, 255, 0.12)",
                    color: kind === "radio" ? "#86efac" : "#9aa2ab",
                  }}
                >
                  <RadioSignalIcon size={11} />
                  <span>Kanał radiowy</span>
                </button>
              </div>
            )}

            {/* RADIO STEP 1: full height for station discovery */}
            {isRadioStep1 && (
              <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
                <RadioStationPicker
                  serverBaseUrl={serverBaseUrl}
                  token={token}
                  selected={radioStation}
                  fillHeight
                  autoOpenMap
                  onSelect={(station) => {
                    setRadioStation(station);
                    setError(null);
                    if (!nameTouched || name.trim().length === 0) {
                      setName(station.name.slice(0, 48));
                    }
                  }}
                />
              </div>
            )}

            {/* STANDARD OR RADIO STEP 2: settings */}
            {!isRadioStep1 && (
              <>
                {isRadioStep2 && radioStation && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "8px 10px",
                      borderRadius: 4,
                      backgroundColor: "rgba(56, 217, 119, 0.1)",
                      border: "1px solid rgba(56, 217, 119, 0.45)",
                      flexShrink: 0,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        style={{
                          fontSize: 11.5,
                          fontWeight: 700,
                          color: "#d6ffe6",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          display: "flex",
                          alignItems: "center",
                          gap: 5,
                        }}
                      >
                        <RadioSignalIcon size={11} />
                        <span>{radioStation.name}</span>
                      </div>
                      <div
                        style={{
                          fontSize: 9.5,
                          color: "#8be4b0",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {[
                          radioStation.countryCode,
                          radioStation.codec,
                          radioStation.bitrate ? `${radioStation.bitrate} kbps` : null,
                          radioStation.tags.slice(0, 2).join(", "),
                        ]
                          .filter(Boolean)
                          .join(" · ") || radioStation.streamUrl}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      <button
                        type="button"
                        onClick={() => {
                          if (isPreviewingSelected) {
                            radioPlayer.stopPreview();
                          } else {
                            radioPlayer.startPreview(radioStation.streamUrl);
                          }
                        }}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          padding: "3px 7px",
                          borderRadius: 3,
                          background: "rgba(56, 217, 119, 0.2)",
                          border: "1px solid rgba(56, 217, 119, 0.55)",
                          color: "#d6ffe6",
                          fontSize: 9.5,
                          fontFamily: "var(--hw-font-mono)",
                          cursor: "pointer",
                        }}
                      >
                        {isPreviewingSelected ? (
                          previewStatus === "connecting" || previewStatus === "buffering" ? (
                            "..."
                          ) : (
                            <>
                              <StopIcon size={8} />
                              <span>Stop</span>
                            </>
                          )
                        ) : (
                          <>
                            <PlayIcon size={8} />
                            <span>Odsłuch</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setError(null);
                          setStep(1);
                        }}
                        style={{
                          padding: "3px 7px",
                          borderRadius: 3,
                          background: "rgba(255, 255, 255, 0.06)",
                          border: "1px solid rgba(255, 255, 255, 0.16)",
                          color: "#c8d0d8",
                          fontSize: 9.5,
                          fontFamily: "var(--hw-font-mono)",
                          cursor: "pointer",
                        }}
                      >
                        Zmień
                      </button>
                    </div>
                  </div>
                )}

                <label className="hw-field-label">
                  Nazwa kanału (2–48 znaków)
                  <input
                    type="text"
                    className="hw-input"
                    value={name}
                    onChange={(e) => {
                      setNameTouched(true);
                      setName(e.target.value);
                    }}
                    placeholder={kind === "radio" ? "np. Radio Kaszëbë" : "np. Piątkowe Memy"}
                    minLength={2}
                    maxLength={48}
                    required
                  />
                </label>

                <label className="hw-field-label">
                  <span>
                    Maksymalna długość klipu:{" "}
                    <strong style={{ color: "#f5a623" }}>{maxClipSec}s</strong>
                  </span>
                  <input
                    type="range"
                    className="hw-range"
                    min={MIN_ROOM_CLIP_LIMIT_SEC}
                    max={MAX_VIDEO_DURATION_SEC}
                    step={1}
                    value={maxClipSec}
                    onChange={(e) => setMaxClipSec(Number(e.target.value))}
                  />
                  <span className="hw-field-hint">
                    Zakres: {MIN_ROOM_CLIP_LIMIT_SEC}s – {MAX_VIDEO_DURATION_SEC}s
                  </span>
                </label>

                <label className="hw-field-label">
                  <span>
                    Maksymalna długość głosówki (MSG):{" "}
                    <strong style={{ color: "#f5a623" }}>{maxVoiceSec}s</strong>
                  </span>
                  <input
                    type="range"
                    className="hw-range"
                    min={MIN_ROOM_VOICE_LIMIT_SEC}
                    max={MAX_VOICE_DURATION_SEC}
                    step={1}
                    value={maxVoiceSec}
                    onChange={(e) => setMaxVoiceSec(Number(e.target.value))}
                  />
                  <span className="hw-field-hint">
                    Zakres: {MIN_ROOM_VOICE_LIMIT_SEC}s – {MAX_VOICE_DURATION_SEC}s
                  </span>
                </label>

                <label className="hw-check-row">
                  <input
                    type="checkbox"
                    checked={fifoQueue}
                    onChange={(e) => setFifoQueue(e.target.checked)}
                  />
                  <span>Kolejka FIFO (tylko 1 filmik naraz na tym kanale)</span>
                </label>

                <label className="hw-check-row">
                  <input
                    type="checkbox"
                    checked={isPrivate}
                    onChange={(e) => setIsPrivate(e.target.checked)}
                  />
                  <span>Kanał chroniony hasłem</span>
                </label>

                {isPrivate && (
                  <label className="hw-field-label">
                    Hasło kanału
                    <input
                      type="password"
                      className="hw-input"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Wpisz hasło kanału"
                      minLength={1}
                      maxLength={128}
                      required
                    />
                  </label>
                )}
              </>
            )}

            {error && <div className="hw-error-box" style={{ flexShrink: 0 }}>{error}</div>}
          </div>

          <div className="hw-modal-footer">
            {isRadioStep1 ? (
              <>
                <TactileKey type="button" onClick={handleClose}>
                  Anuluj
                </TactileKey>
                <TactileKey
                  type="button"
                  variant="primary"
                  disabled={!radioStation}
                  onClick={handleNextStep}
                >
                  Dalej →
                </TactileKey>
              </>
            ) : isRadioStep2 ? (
              <>
                <TactileKey
                  type="button"
                  onClick={() => {
                    setError(null);
                    setStep(1);
                  }}
                  disabled={submitting}
                >
                  ← Wstecz
                </TactileKey>
                <TactileKey type="submit" variant="primary" disabled={submitting}>
                  {submitting ? "Tworzenie..." : "Utwórz kanał"}
                </TactileKey>
              </>
            ) : (
              <>
                <TactileKey type="button" onClick={handleClose} disabled={submitting}>
                  Anuluj
                </TactileKey>
                <TactileKey type="submit" variant="primary" disabled={submitting}>
                  {submitting ? "Tworzenie..." : "Utwórz kanał"}
                </TactileKey>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

/* ==========================================================================
   2. Join Password-Protected Room Modal
   ========================================================================== */

interface JoinPasswordModalProps {
  room: RoomSummary;
  error: string | null;
  submitting: boolean;
  onClose: () => void;
  onSubmit: (password: string) => void;
}

export function JoinPasswordModal({
  room,
  error,
  submitting,
  onClose,
  onSubmit,
}: JoinPasswordModalProps) {
  const [password, setPassword] = useState("");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!password.trim()) {
      return;
    }
    onSubmit(password);
  }

  return (
    <div className="hw-modal-backdrop" role="dialog" aria-modal="true" aria-label="Hasło kanału">
      <div className="hw-modal-card">
        <div className="hw-modal-header" data-tauri-drag-region>
          <span className="hw-modal-title" data-tauri-drag-region>
            <LedPip state="amber" />
            <span className="hw-silkscreen" data-tauri-drag-region style={{ fontSize: 10, color: "#d6dce2" }}>
              Kanał chroniony hasłem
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

        <form className="hw-modal-form" onSubmit={handleSubmit}>
          <div className="hw-modal-body">
            <p style={{ margin: 0, fontSize: 11.5, color: "#c8d0d8", lineHeight: 1.4 }}>
              Podaj hasło, aby dołączyć do kanału{" "}
              <strong style={{ color: "#f5a623" }}>{room.name}</strong>:
            </p>
            <input
              type="password"
              className="hw-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Hasło kanału"
              autoFocus
              required
            />
            {error && <div className="hw-error-box">{error}</div>}
          </div>
          <div className="hw-modal-footer">
            <TactileKey type="button" onClick={onClose} disabled={submitting}>
              Anuluj
            </TactileKey>
            <TactileKey type="submit" variant="primary" disabled={submitting}>
              {submitting ? "Dołączanie..." : "Dołącz"}
            </TactileKey>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ==========================================================================
   3. Moderator Room Settings + Admin Server Password Modal
   ========================================================================== */

interface RoomSettingsModalProps {
  serverBaseUrl: string;
  token: string;
  room: RoomSummary;
  isAdmin: boolean;
  onClose: () => void;
  onRoomUpdated: (updated: RoomSummary) => void;
  onRoomDeleted?: (roomId: string) => void;
}

type PasswordChangeMode = "keep" | "set" | "remove";

export function RoomSettingsModal({
  serverBaseUrl,
  token,
  room,
  isAdmin,
  onClose,
  onRoomUpdated,
  onRoomDeleted,
}: RoomSettingsModalProps) {
  const [name, setName] = useState(room.name);
  const [maxClipSec, setMaxClipSec] = useState(room.maxClipSec);
  const [maxVoiceSec, setMaxVoiceSec] = useState(
    room.maxVoiceSec ?? MAX_VOICE_DURATION_SEC,
  );
  const [fifoQueue, setFifoQueue] = useState(Boolean(room.fifoQueue));
  const [radioStation, setRadioStation] = useState<RadioStation | null>(
    room.radioStation ?? null,
  );
  const [showStationEditor, setShowStationEditor] = useState(false);
  const [passwordMode, setPasswordMode] = useState<PasswordChangeMode>("keep");
  const [roomPassword, setRoomPassword] = useState("");
  const [roomSaving, setRoomSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [roomDeleting, setRoomDeleting] = useState(false);
  const [roomMessage, setRoomMessage] = useState<string | null>(null);
  const [roomError, setRoomError] = useState<string | null>(null);

  // Admin-only server join password section
  const [newServerPassword, setNewServerPassword] = useState("");
  const [serverPwSaving, setServerPwSaving] = useState(false);
  const [serverPwMessage, setServerPwMessage] = useState<string | null>(null);
  const [serverPwError, setServerPwError] = useState<string | null>(null);

  async function handleSaveRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRoomError(null);
    setRoomMessage(null);

    const payload: UpdateRoomSettingsRequest = {};
    const trimmedName = name.trim();
    if (trimmedName !== room.name) {
      payload.name = trimmedName;
    }
    if (maxClipSec !== room.maxClipSec) {
      payload.maxClipSec = maxClipSec;
    }
    if (maxVoiceSec !== (room.maxVoiceSec ?? MAX_VOICE_DURATION_SEC)) {
      payload.maxVoiceSec = maxVoiceSec;
    }
    if (fifoQueue !== Boolean(room.fifoQueue)) {
      payload.fifoQueue = fifoQueue;
    }
    if (
      room.kind === "radio" &&
      radioStation &&
      radioStation.streamUrl !== room.radioStation?.streamUrl
    ) {
      payload.radioStation = radioStation;
    }
    if (passwordMode === "set") {
      payload.password = roomPassword;
    } else if (passwordMode === "remove") {
      payload.password = null;
    }

    const parsed = updateRoomSettingsRequestSchema.safeParse(payload);
    if (!parsed.success) {
      soundEffects.playError();
      setRoomError(
        parsed.error.issues[0]?.message ?? "Wprowadź przynajmniej jedną zmianę.",
      );
      return;
    }

    setRoomSaving(true);
    try {
      const response = await apiClient.updateRoomSettings(
        serverBaseUrl,
        token,
        room.id,
        parsed.data,
      );
      soundEffects.playSuccess();
      onRoomUpdated(response.room);
      setRoomMessage("Zapisano ustawienia kanału.");
      setPasswordMode("keep");
      setRoomPassword("");
    } catch (err) {
      soundEffects.playError();
      setRoomError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się zapisać ustawień kanału.",
      );
    } finally {
      setRoomSaving(false);
    }
  }

  async function handleDeleteRoom() {
    setRoomError(null);
    setRoomMessage(null);
    setRoomDeleting(true);
    try {
      await apiClient.deleteRoom(serverBaseUrl, token, room.id);
      soundEffects.playSuccess();
      onRoomDeleted?.(room.id);
    } catch (err) {
      soundEffects.playError();
      setRoomError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się usunąć kanału.",
      );
      setConfirmDelete(false);
    } finally {
      setRoomDeleting(false);
    }
  }

  async function handleChangeServerPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setServerPwError(null);
    setServerPwMessage(null);

    const parsed = changeServerPasswordRequestSchema.safeParse({
      newServerPassword,
    });
    if (!parsed.success) {
      soundEffects.playError();
      setServerPwError(
        parsed.error.issues[0]?.message ?? "Hasło musi mieć min. 4 znaki.",
      );
      return;
    }

    setServerPwSaving(true);
    try {
      await apiClient.changeServerPassword(serverBaseUrl, token, parsed.data);
      soundEffects.playSuccess();
      setNewServerPassword("");
      setServerPwMessage("Hasło dołączenia do serwera zostało zaktualizowane.");
    } catch (err) {
      soundEffects.playError();
      setServerPwError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się zmienić hasła serwera.",
      );
    } finally {
      setServerPwSaving(false);
    }
  }

  return (
    <div className="hw-modal-backdrop" role="dialog" aria-modal="true" aria-label="Ustawienia kanału">
      <div className="hw-modal-card">
        <div className="hw-modal-header" data-tauri-drag-region>
          <span className="hw-modal-title" data-tauri-drag-region>
            <LedPip state="amber" />
            <span className="hw-silkscreen" data-tauri-drag-region style={{ fontSize: 10, color: "#d6dce2" }}>
              Ustawienia kanału: {room.name}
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

        <div className="hw-modal-body hw-lcd-scroll">
          <form onSubmit={(e) => void handleSaveRoom(e)} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <label className="hw-field-label">
              Nazwa kanału
              <input
                type="text"
                className="hw-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                minLength={2}
                maxLength={48}
                disabled={room.isDefault || isRadioMapRoom(room)}
                required
              />
            </label>

            <label className="hw-field-label">
              <span>
                Maksymalna długość klipu:{" "}
                <strong style={{ color: "#f5a623" }}>{maxClipSec}s</strong>
              </span>
              <input
                type="range"
                className="hw-range"
                min={MIN_ROOM_CLIP_LIMIT_SEC}
                max={MAX_VIDEO_DURATION_SEC}
                step={1}
                value={maxClipSec}
                onChange={(e) => setMaxClipSec(Number(e.target.value))}
              />
            </label>

            <label className="hw-field-label">
              <span>
                Maksymalna długość głosówki (MSG):{" "}
                <strong style={{ color: "#f5a623" }}>{maxVoiceSec}s</strong>
              </span>
              <input
                type="range"
                className="hw-range"
                min={MIN_ROOM_VOICE_LIMIT_SEC}
                max={MAX_VOICE_DURATION_SEC}
                step={1}
                value={maxVoiceSec}
                onChange={(e) => setMaxVoiceSec(Number(e.target.value))}
              />
            </label>

            <label className="hw-check-row">
              <input
                type="checkbox"
                checked={fifoQueue}
                onChange={(e) => setFifoQueue(e.target.checked)}
              />
              <span>Kolejka FIFO (1 filmik naraz na tym kanale)</span>
            </label>
            <span className="hw-field-hint" style={{ marginTop: -6 }}>
              Ogranicza odtwarzanie do 1 klipu naraz wyłącznie na tym kanale (nie blokuje innych kanałów).
            </span>

            {room.kind === "radio" && (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  padding: 8,
                  borderRadius: 3,
                  backgroundColor: "rgba(11, 20, 16, 0.7)",
                  border: "1px solid rgba(56, 217, 119, 0.35)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <span className="hw-field-label" style={{ margin: 0, color: "#86efac" }}>
                    Stacja radiowa: {radioStation?.name ?? "—"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowStationEditor((v) => !v)}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#6be4ff",
                      fontFamily: "var(--hw-font-mono)",
                      fontSize: 9.5,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    {showStationEditor ? "Ukryj" : "Zmień stację"}
                  </button>
                </div>
                {showStationEditor && (
                  <RadioStationPicker
                    serverBaseUrl={serverBaseUrl}
                    token={token}
                    selected={radioStation}
                    onSelect={setRadioStation}
                  />
                )}
              </div>
            )}

            {!room.isDefault && !isRadioMapRoom(room) && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span className="hw-field-label">Hasło kanału</span>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                  <label className="hw-check-row">
                    <input
                      type="radio"
                      name="pwMode"
                      checked={passwordMode === "keep"}
                      onChange={() => setPasswordMode("keep")}
                    />
                    Bez zmian
                  </label>
                  <label className="hw-check-row">
                    <input
                      type="radio"
                      name="pwMode"
                      checked={passwordMode === "set"}
                      onChange={() => setPasswordMode("set")}
                    />
                    Ustaw / zmień
                  </label>
                  {room.hasPassword && (
                    <label className="hw-check-row">
                      <input
                        type="radio"
                        name="pwMode"
                        checked={passwordMode === "remove"}
                        onChange={() => setPasswordMode("remove")}
                      />
                      Usuń hasło (otwarty)
                    </label>
                  )}
                </div>

                {passwordMode === "set" && (
                  <input
                    type="password"
                    className="hw-input"
                    value={roomPassword}
                    onChange={(e) => setRoomPassword(e.target.value)}
                    placeholder="Nowe hasło kanału"
                    minLength={1}
                    maxLength={128}
                    required
                  />
                )}
              </div>
            )}

            {roomError && <div className="hw-error-box">{roomError}</div>}
            {roomMessage && <div className="hw-success-box">{roomMessage}</div>}

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: !room.isDefault && !isRadioMapRoom(room) ? "space-between" : "flex-end",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              {!room.isDefault && !isRadioMapRoom(room) && (
                confirmDelete ? (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <TactileKey
                      type="button"
                      variant="danger"
                      disabled={roomDeleting}
                      onClick={() => void handleDeleteRoom()}
                    >
                      {roomDeleting ? "Usuwanie..." : "Potwierdź usunięcie"}
                    </TactileKey>
                    <TactileKey
                      type="button"
                      disabled={roomDeleting}
                      onClick={() => setConfirmDelete(false)}
                    >
                      Anuluj
                    </TactileKey>
                  </div>
                ) : (
                  <TactileKey
                    type="button"
                    variant="danger"
                    disabled={roomSaving}
                    onClick={() => setConfirmDelete(true)}
                  >
                    Usuń kanał
                  </TactileKey>
                )
              )}
              <TactileKey type="submit" variant="primary" disabled={roomSaving || roomDeleting}>
                {roomSaving ? "Zapisywanie..." : "Zapisz ustawienia kanału"}
              </TactileKey>
            </div>
          </form>

          {isAdmin && (
            <>
              <hr className="hw-seam" />
              <form
                onSubmit={(e) => void handleChangeServerPassword(e)}
                style={{ display: "flex", flexDirection: "column", gap: 10 }}
              >
                <span className="hw-silkscreen" style={{ color: "#f5a623" }}>
                  Panel Administratora — Zmień hasło serwera
                </span>
                <label className="hw-field-label">
                  Nowe hasło dołączenia (rejestracja nowych kont)
                  <input
                    type="password"
                    className="hw-input"
                    value={newServerPassword}
                    onChange={(e) => setNewServerPassword(e.target.value)}
                    placeholder="Min. 4 znaki"
                    minLength={4}
                    maxLength={128}
                    required
                  />
                </label>

                {serverPwError && <div className="hw-error-box">{serverPwError}</div>}
                {serverPwMessage && <div className="hw-success-box">{serverPwMessage}</div>}

                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <TactileKey type="submit" variant="primary" disabled={serverPwSaving}>
                    {serverPwSaving ? "Aktualizowanie..." : "Zmień hasło serwera"}
                  </TactileKey>
                </div>
              </form>
            </>
          )}
        </div>

        <div className="hw-modal-footer">
          <TactileKey type="button" onClick={onClose}>
            Zamknij
          </TactileKey>
        </div>
      </div>
    </div>
  );
}

/* ==========================================================================
   4. 1-Click Update Available Modal
   ========================================================================== */

export interface PendingUpdateInfo {
  version: string;
  notes?: string;
  mandatory?: boolean;
}

interface UpdateAvailableModalProps {
  update: PendingUpdateInfo;
  onClose: () => void;
}

export function UpdateAvailableModal({
  update,
  onClose,
}: UpdateAvailableModalProps) {
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<UpdaterProgressEvent | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!installing) {
      return;
    }
    setProgress(null);
    const unsubscribe = nativeBridge.onUpdaterProgress((event) => {
      setProgress(event);
    });
    return unsubscribe;
  }, [installing]);

  async function handleInstall() {
    setInstalling(true);
    setProgress(null);
    setError(null);
    soundEffects.playClick();
    try {
      await nativeBridge.installAvailableUpdate();
      soundEffects.playSuccess();
    } catch (err) {
      soundEffects.playError();
      const rawMessage =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "";
      setError(rawMessage.trim() || "Nie udało się zainstalować aktualizacji.");
      setInstalling(false);
    }
  }

  let progressPercent: number | null = null;
  if (progress?.stage === "downloading") {
    if (progress.contentLength && progress.contentLength > 0) {
      progressPercent = Math.max(
        0,
        Math.min(
          100,
          Math.round((progress.downloadedBytes / progress.contentLength) * 100),
        ),
      );
    }
  } else if (
    progress?.stage === "installing" ||
    progress?.stage === "restarting"
  ) {
    progressPercent = 100;
  }

  let progressLabel = "Pobieranie aktualizacji...";
  if (progress?.stage === "downloading") {
    progressLabel =
      progressPercent !== null
        ? `Pobieranie aktualizacji... ${progressPercent}%`
        : "Pobieranie aktualizacji...";
  } else if (progress?.stage === "installing") {
    progressLabel = "Instalowanie...";
  } else if (progress?.stage === "restarting") {
    progressLabel = "Restartowanie...";
  }

  return (
    <div className="hw-modal-backdrop" role="dialog" aria-modal="true" aria-label="Aktualizacja aplikacji">
      <div className="hw-modal-card">
        <div className="hw-modal-header" data-tauri-drag-region>
          <span className="hw-modal-title" data-tauri-drag-region>
            <LedPip state="amber" pulse={installing} />
            <span className="hw-silkscreen" data-tauri-drag-region style={{ fontSize: 10, color: "#d6dce2" }}>
              Aktualizacja Media Share Comms
            </span>
          </span>
          {!update.mandatory && (
            <TactileKey
              type="button"
              onClick={onClose}
              disabled={installing}
              style={{ minHeight: 24, minWidth: 24, padding: "0 6px", fontSize: 11 }}
              aria-label="Zamknij"
            >
              ×
            </TactileKey>
          )}
        </div>

        <div className="hw-modal-body">
          <div className="hw-info-box" style={{ fontWeight: 700, fontSize: 12 }}>
            Dostępna aktualizacja v{update.version} — kliknij OK, aby zaktualizować
          </div>

          {update.notes && (
            <div
              className="hw-recessed"
              style={{
                padding: "8px 10px",
                fontSize: 11,
                color: "#c8d0d8",
                whiteSpace: "pre-wrap",
                lineHeight: 1.45,
              }}
            >
              {update.notes}
            </div>
          )}

          {installing && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 11,
                  color: "#f5a623",
                }}
              >
                <span>{progressLabel}</span>
                {progressPercent !== null && <span>{progressPercent}%</span>}
              </div>
              <div
                className="hw-progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPercent ?? undefined}
              >
                <div
                  className={`hw-progress-fill${progressPercent === null ? " hw-progress-fill--indeterminate" : ""}`}
                  style={
                    progressPercent !== null
                      ? { width: `${progressPercent}%` }
                      : undefined
                  }
                />
              </div>
            </div>
          )}

          {!nativeBridge.isTauriRuntime() && (
            <p className="hw-field-hint" style={{ margin: 0 }}>
              Tryb przeglądarki: automatyczny instalator działa w aplikacji desktopowej Tauri.
            </p>
          )}

          {error && <div className="hw-error-box">{error}</div>}
        </div>

        <div className="hw-modal-footer">
          {!update.mandatory && (
            <TactileKey type="button" onClick={onClose} disabled={installing}>
              Później
            </TactileKey>
          )}
          <TactileKey
            type="button"
            variant="primary"
            disabled={installing}
            onClick={() => void handleInstall()}
          >
            {installing ? progressLabel : "OK"}
          </TactileKey>
        </div>
      </div>
    </div>
  );
}
