import { useEffect, useState, type CSSProperties } from "react";
import type { AvatarPhase } from "@media-share/shared";
import {
  getDefaultAvatarUrl,
  resolveAvatarUrl,
} from "../assets/avatars/defaultAvatars";
import type { SpeechAvatarFrame } from "../utils/avatarLipSync";
import { buildSliceClipPath, useHoloGlitch } from "../utils/holoGlitch";

export interface AvatarImageProps {
  src?: string | null;
  phase?: AvatarPhase;
  alt: string;
  title?: string;
  size: number;
  serverBaseUrl?: string;
  token?: string;
  className?: string;
  style?: CSSProperties;
}

export function AvatarImage({
  src,
  phase = "closed",
  alt,
  title,
  size,
  serverBaseUrl,
  token,
  className,
  style,
}: AvatarImageProps) {
  const resolved = resolveAvatarUrl(src, phase, serverBaseUrl, token);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  useEffect(() => {
    setFailedSrc(null);
  }, [resolved]);

  const effectiveSrc =
    failedSrc === resolved ? getDefaultAvatarUrl(phase) : resolved;

  return (
    <img
      src={effectiveSrc}
      alt={alt}
      title={title}
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => {
        if (effectiveSrc !== getDefaultAvatarUrl(phase)) {
          setFailedSrc(resolved);
        }
      }}
      className={className}
      style={{
        width: size,
        height: size,
        objectFit: "cover",
        display: "block",
        borderRadius: 2,
        flexShrink: 0,
        backgroundColor: "#0e1210",
        ...style,
      }}
    />
  );
}

export interface TalkingAvatarProps {
  closedUrl?: string | null;
  openUrl?: string | null;
  alt: string;
  frame: SpeechAvatarFrame;
  tone?: "amber" | "live";
  hologram?: boolean;
  reducedMotion?: boolean;
  serverBaseUrl?: string;
  token?: string;
  className?: string;
  style?: CSSProperties;
}

/**
 * Dual-layer talking avatar that pre-mounts both closed and open phases simultaneously
 * so lip-sync transitions have zero flicker or network delay.
 */
export function TalkingAvatar({
  closedUrl,
  openUrl,
  alt,
  frame,
  tone = "amber",
  hologram = true,
  reducedMotion = false,
  serverBaseUrl,
  token,
  className,
  style,
}: TalkingAvatarProps) {
  const resolvedClosed = resolveAvatarUrl(
    closedUrl,
    "closed",
    serverBaseUrl,
    token,
  );
  const resolvedOpen = resolveAvatarUrl(openUrl, "open", serverBaseUrl, token);

  const [closedFailed, setClosedFailed] = useState<string | null>(null);
  const [openFailed, setOpenFailed] = useState<string | null>(null);

  useEffect(() => {
    setClosedFailed(null);
  }, [resolvedClosed]);

  useEffect(() => {
    setOpenFailed(null);
  }, [resolvedOpen]);

  const effectiveClosed =
    closedFailed === resolvedClosed
      ? getDefaultAvatarUrl("closed")
      : resolvedClosed;
  const effectiveOpen =
    openFailed === resolvedOpen ? getDefaultAvatarUrl("open") : resolvedOpen;

  const isSpeaking = frame.energy > 0.08 || frame.isOpen;
  const energy = Number.isFinite(frame.energy)
    ? Math.max(0, Math.min(1, frame.energy))
    : 0;
  const activeFrameUrl = frame.isOpen ? effectiveOpen : effectiveClosed;
  const borderColor =
    tone === "live"
      ? isSpeaking
        ? "rgba(255, 155, 147, 0.72)"
        : "rgba(229, 82, 72, 0.45)"
      : isSpeaking
        ? "rgba(255, 210, 125, 0.68)"
        : "rgba(245, 166, 35, 0.36)";

  const rootClassName = [
    className,
    hologram ? "hud-vox-holo" : "",
    hologram && tone === "live" ? "is-live" : "",
    hologram && isSpeaking ? "is-speaking" : "",
    hologram && reducedMotion ? "is-reduced-motion" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const rootStyle = {
    position: "relative",
    overflow: "hidden",
    backgroundColor: "#0d110e",
    borderRight: `1px solid ${borderColor}`,
    transition: "border-color 80ms linear",
    ...(hologram ? ({ "--holo-energy": energy.toFixed(3) } as CSSProperties) : {}),
    ...style,
  } satisfies CSSProperties;

  const isLiveHolo = hologram && tone === "live" && !reducedMotion;
  const glitch = useHoloGlitch(isLiveHolo, {
    maxShiftPx: 6,
    minDelayMs: 1200,
    maxDelayMs: 4400,
  });

  const stageStyle: CSSProperties = {
    position: "relative",
    width: "100%",
    height: "100%",
    ...(glitch && glitch.kind !== "slice"
      ? {
          transform:
            glitch.kind === "shear"
              ? `translate3d(${glitch.shiftPx}px, 0, 0) skewX(${glitch.skewDeg}deg)`
              : `translate3d(${glitch.shiftPx}px, 0, 0)`,
          opacity: glitch.opacity,
        }
      : undefined),
  };

  return (
    <div
      className={rootClassName}
      data-hologram={hologram ? "true" : "false"}
      data-holo-tone={hologram ? tone : undefined}
      style={rootStyle}
    >
      <div
        className={hologram ? "hud-vox-holo-stage" : undefined}
        style={stageStyle}
      >
        <img
          src={effectiveClosed}
          alt={alt}
          decoding="async"
          draggable={false}
          onError={() => {
            if (effectiveClosed !== getDefaultAvatarUrl("closed")) {
              setClosedFailed(resolvedClosed);
            }
          }}
          className={hologram ? "hud-vox-holo-img" : undefined}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            display: "block",
            opacity: frame.isOpen ? 0 : 1,
          }}
        />
        <img
          src={effectiveOpen}
          alt=""
          aria-hidden="true"
          decoding="async"
          draggable={false}
          onError={() => {
            if (effectiveOpen !== getDefaultAvatarUrl("open")) {
              setOpenFailed(resolvedOpen);
            }
          }}
          className={hologram ? "hud-vox-holo-img" : undefined}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            display: "block",
            opacity: frame.isOpen ? 1 : 0,
          }}
        />
        {hologram && (
          <img
            src={activeFrameUrl}
            alt=""
            aria-hidden="true"
            decoding="async"
            draggable={false}
            className="hud-vox-holo-ghost"
          />
        )}
        {isLiveHolo && glitch?.kind === "slice" && (
          <img
            src={activeFrameUrl}
            alt=""
            aria-hidden="true"
            decoding="async"
            draggable={false}
            className="hud-vox-holo-slice"
            style={{
              clipPath: buildSliceClipPath(glitch),
              transform: `translate3d(${glitch.shiftPx}px, 0, 0)`,
            }}
          />
        )}
      </div>
      {hologram && (
        <>
          <div className="hud-vox-holo-grid" aria-hidden="true" />
          {tone === "live" && (
            <div className="hud-vox-holo-sweep" aria-hidden="true" />
          )}
          <div className="hud-vox-holo-meter" aria-hidden="true">
            <span className="hud-vox-holo-meter-fill" />
          </div>
          <span className="hud-vox-holo-corner hud-vox-holo-corner--tl" aria-hidden="true" />
          <span className="hud-vox-holo-corner hud-vox-holo-corner--tr" aria-hidden="true" />
          <span className="hud-vox-holo-corner hud-vox-holo-corner--bl" aria-hidden="true" />
          <span className="hud-vox-holo-corner hud-vox-holo-corner--br" aria-hidden="true" />
        </>
      )}
    </div>
  );
}
