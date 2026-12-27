import { memo } from "react";

export interface MicLevelMeterProps {
  /** Normalized microphone RMS level in `[0, 1]`. */
  level: number;
  paused?: boolean;
  hasAudio?: boolean;
  orientation?: "vertical" | "horizontal";
  segments?: number;
}

/**
 * Hardware-styled segmented LED microphone level meter (VU bar).
 * Vertical mode is displayed on the right side of the MED video recorder deck;
 * horizontal mode can be used in compact MSG voice recording bars.
 */
export const MicLevelMeter = memo(function MicLevelMeter({
  level,
  paused = false,
  hasAudio = true,
  orientation = "vertical",
  segments = 14,
}: MicLevelMeterProps) {
  const clamped = paused || !hasAudio ? 0 : Math.max(0, Math.min(1, level));
  const litCount = Math.round(clamped * segments);

  const getSegmentColor = (indexFromLow: number): string => {
    const ratio = (indexFromLow + 1) / segments;
    if (ratio >= 0.85) {
      return "#e55248"; // red peak
    }
    if (ratio >= 0.6) {
      return "#f5a623"; // amber nominal-high
    }
    return "#4ee88a"; // phosphor green active
  };

  if (orientation === "horizontal") {
    return (
      <div
        role="meter"
        aria-label="Poziom mikrofonu"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clamped * 100)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 2,
          height: 12,
          padding: "2px 4px",
          background: "rgba(5, 7, 6, 0.85)",
          border: "1px solid rgba(245, 166, 35, 0.25)",
          borderRadius: 2,
          flex: 1,
          minWidth: 0,
        }}
      >
        {Array.from({ length: segments }).map((_, idx) => {
          const isLit = idx < litCount;
          const color = getSegmentColor(idx);
          return (
            <span
              key={idx}
              style={{
                flex: 1,
                height: "100%",
                borderRadius: 1,
                backgroundColor: isLit ? color : "rgba(245, 166, 35, 0.1)",
                boxShadow: isLit ? `0 0 5px ${color}` : "none",
                transition: "background-color 60ms linear",
              }}
            />
          );
        })}
      </div>
    );
  }

  return (
    <div
      role="meter"
      aria-label="Poziom mikrofonu"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped * 100)}
      title={
        !hasAudio
          ? "Brak wykrytego mikrofonu"
          : paused
            ? "Mikrofon wstrzymany (pauza)"
            : "Poziom mikrofonu"
      }
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 3,
        width: 22,
        alignSelf: "stretch",
        flexShrink: 0,
        padding: "4px 3px",
        background: "rgba(5, 7, 6, 0.85)",
        border: "1px solid rgba(245, 166, 35, 0.28)",
        borderRadius: 3,
      }}
    >
      <div
        style={{
          flex: 1,
          width: "100%",
          display: "flex",
          flexDirection: "column-reverse",
          gap: 2,
          minHeight: 0,
        }}
      >
        {Array.from({ length: segments }).map((_, idx) => {
          const isLit = idx < litCount;
          const color = getSegmentColor(idx);
          return (
            <span
              key={idx}
              style={{
                flex: 1,
                width: "100%",
                borderRadius: 1,
                backgroundColor: isLit ? color : "rgba(245, 166, 35, 0.1)",
                boxShadow: isLit ? `0 0 6px ${color}` : "none",
                transition: "background-color 60ms linear",
              }}
            />
          );
        })}
      </div>
      <span
        className="hw-lcd-dim"
        style={{
          fontSize: 7.5,
          letterSpacing: "0.04em",
          lineHeight: 1,
          color: !hasAudio
            ? "#e55248"
            : paused
              ? "rgba(245, 166, 35, 0.45)"
              : "#ffd27d",
        }}
      >
        MIC
      </span>
    </div>
  );
});
