import { memo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { CHAT_MESSAGE_MAX_LENGTH } from "@media-share/shared";
import type { RoomSummary } from "@media-share/shared";
import { useLongPressLiveToggle } from "../../hooks/useLongPressLiveToggle";
import type { WsConnectionStatus } from "../../services/wsClient";
import { TactileKey } from "../hardware/TactileKey";

export function MicGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{ display: "block" }}
    >
      <rect
        x="5.5"
        y="1.5"
        width="5"
        height="8"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M3.2 7.5C3.2 10.15 5.35 12.2 8 12.2C10.65 12.2 12.8 10.15 12.8 7.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M8 12.2V14.5M5.5 14.5H10.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface ChatComposerProps {
  activeRoom: RoomSummary | null;
  wsStatus: WsConnectionStatus;
  liveBroadcastMode: boolean;
  voiceSubmitting: boolean;
  roomMaxVoiceSec: number;
  onSendChatMessage: (text: string) => boolean;
  onStartVoiceRecording: () => void;
  onToggleLiveMode: () => void;
}

/**
 * Isolated MSG-screen composer. Keeping the draft textarea state in this small
 * leaf component means typing a single character only re-renders this form
 * instead of the entire multi-thousand-line MediaDeck / LCD subtree.
 */
export const ChatComposer = memo(function ChatComposer({
  activeRoom,
  wsStatus,
  liveBroadcastMode,
  voiceSubmitting,
  roomMaxVoiceSec,
  onSendChatMessage,
  onStartVoiceRecording,
  onToggleLiveMode,
}: ChatComposerProps) {
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const canSend = activeRoom !== null && wsStatus === "connected";
  const micDisabled = !activeRoom || wsStatus !== "connected" || voiceSubmitting;
  const micLiveToggle = useLongPressLiveToggle(onToggleLiveMode, micDisabled);

  const submitDraft = () => {
    const trimmed = draft.trim();
    if (!trimmed || !canSend) {
      return;
    }
    if (onSendChatMessage(trimmed)) {
      setDraft("");
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitDraft();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitDraft();
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        gap: 6,
        overflow: "hidden",
      }}
    >
      <div
        className="hw-lcd-dim"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          fontSize: 9.5,
          letterSpacing: "0.08em",
          textTransform: "uppercase",
          borderBottom: "1px solid rgba(245, 166, 35, 0.16)",
          paddingBottom: 4,
          flexShrink: 0,
        }}
      >
        <span>Nadajnik MSG</span>
        <span>
          {wsStatus === "connected"
            ? "RX READY"
            : wsStatus === "connecting"
              ? "ŁĄCZENIE..."
              : "OFFLINE"}{" "}
          · {draft.length}/{CHAT_MESSAGE_MAX_LENGTH}
        </span>
      </div>

      <textarea
        ref={textareaRef}
        rows={2}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={handleKeyDown}
        maxLength={CHAT_MESSAGE_MAX_LENGTH}
        placeholder={
          canSend ? "Napisz wiadomość..." : "Łączenie z kanałem..."
        }
        aria-label="Treść wiadomości"
        disabled={!canSend}
        className="hw-lcd-textarea hw-lcd-scroll"
        style={{ flex: 1, minHeight: 54 }}
      />

      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <TactileKey
          type="button"
          className={liveBroadcastMode ? "hw-key--danger" : undefined}
          disabled={micDisabled}
          onClick={() => {
            if (micLiveToggle.consumeLongPress()) {
              return;
            }
            onStartVoiceRecording();
          }}
          onPointerDown={micLiveToggle.onPointerDown}
          onPointerUp={micLiveToggle.onPointerUp}
          onPointerCancel={micLiveToggle.onPointerCancel}
          onPointerLeave={micLiveToggle.onPointerLeave}
          onContextMenu={micLiveToggle.onContextMenu}
          aria-label={
            liveBroadcastMode
              ? "Nadaj głosówkę na żywo"
              : "Nagraj wiadomość głosową"
          }
          title={
            liveBroadcastMode
              ? `Nadawaj głosówkę NA ŻYWO (maks. ${roomMaxVoiceSec}s) — PPM lub przytrzymaj: przełącz tryb Live`
              : `Nagraj głosówkę (maks. ${roomMaxVoiceSec}s) — PPM lub przytrzymaj: przełącz tryb Live`
          }
          style={{
            minHeight: 30,
            minWidth: 36,
            padding: "2px 9px",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <MicGlyph size={14} />
        </TactileKey>

        <TactileKey
          type="submit"
          className="hw-key--amber"
          disabled={!canSend || draft.trim().length === 0}
          style={{
            flex: 1,
            minHeight: 30,
            padding: "2px 14px",
            fontSize: 10,
            whiteSpace: "nowrap",
          }}
        >
          Wyślij
        </TactileKey>
      </div>
    </form>
  );
});
