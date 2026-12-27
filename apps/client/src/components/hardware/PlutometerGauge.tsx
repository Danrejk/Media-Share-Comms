import { memo } from "react";
import { usePlutomierz } from "../../hooks/usePlutomierz";
import {
  buildPlutometerSegments,
  formatPlutaValue,
} from "../../utils/plutomierz";

export const PlutometerGauge = memo(function PlutometerGauge() {
  const { value, status, lastUpdatedMs, reconnect } = usePlutomierz();

  const offline = status === "offline";
  const interactive = offline;
  const segments = buildPlutometerSegments(offline ? null : value);
  const readout = offline ? "OFF" : formatPlutaValue(value);
  const statusLabel =
    status === "online"
      ? "ONLINE"
      : status === "connecting"
        ? "ŁĄCZENIE"
        : "OFFLINE";
  const lastUpdatedLabel =
    lastUpdatedMs !== null
      ? new Date(lastUpdatedMs).toLocaleTimeString("pl-PL", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
      : null;
  const titleParts = [
    `Plutomierz: ${statusLabel}`,
    value !== null ? `${formatPlutaValue(value)} Plut` : null,
    lastUpdatedLabel ? `aktualizacja ${lastUpdatedLabel}` : null,
    offline ? "Kliknij, aby połączyć ponownie" : null,
  ].filter(Boolean);

  return (
    <div
      className={`hw-plutometer hw-plutometer--${status}${
        interactive ? " is-interactive" : ""
      }`}
      role={interactive ? "button" : "img"}
      tabIndex={interactive ? 0 : undefined}
      aria-label={`Plutomierz: ${formatPlutaValue(value)} Plut (${statusLabel})`}
      title={titleParts.join(" · ")}
      onClick={
        interactive
          ? (event) => {
              event.stopPropagation();
              reconnect();
            }
          : undefined
      }
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                reconnect();
              }
            }
          : undefined
      }
      onMouseDown={(event) => event.stopPropagation()}
    >
      <span className="hw-plutometer-face">
        <span
          className={`hw-plutometer-led hw-plutometer-led--${status}`}
          aria-hidden="true"
        />
        <span className="hw-plutometer-brand" aria-hidden="true">
          PLUT
        </span>

        <span className="hw-plutometer-bargraph" aria-hidden="true">
          {segments.map((segment) => (
            <span
              key={segment.index}
              className={`hw-plutometer-seg hw-plutometer-seg--${segment.color}${
                segment.lit ? " is-lit" : ""
              }`}
            />
          ))}
        </span>

        <span className="hw-plutometer-readout" aria-hidden="true">
          {readout}
        </span>
      </span>
      <span className="hw-plutometer-glass" aria-hidden="true" />
    </div>
  );
});
