import { memo, useEffect, useState } from "react";
import type { RadioStation, RoomSummary } from "@media-share/shared";
import { apiClient, ApiClientError } from "../../services/apiClient";
import { PlayIcon, StopIcon } from "../hardware/RadioIcons";

export interface LiveRadioMapDeckProps {
  room: RoomSummary;
  serverBaseUrl: string;
  token: string;
  tuning: boolean;
  onTuneStation: (station: RadioStation) => void;
}

export const LiveRadioMapDeck = memo(function LiveRadioMapDeck({
  room,
  serverBaseUrl,
  token,
  tuning,
  onTuneStation,
}: LiveRadioMapDeckProps) {
  const [query, setQuery] = useState("");
  const [presets, setPresets] = useState<RadioStation[]>([]);
  const [results, setResults] = useState<RadioStation[]>([]);
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!serverBaseUrl || !token) return;
    let cancelled = false;
    apiClient
      .getRadioPresets(serverBaseUrl, token)
      .then((res) => {
        if (!cancelled) setPresets(res.stations);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [serverBaseUrl, token]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await apiClient.searchRadioStations(serverBaseUrl, token, {
          q: trimmed,
          limit: 20,
        });
        if (!cancelled) {
          setResults(res.stations);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof ApiClientError
              ? err.message
              : "Nie udało się wyszukać stacji.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, serverBaseUrl, token]);

  const handleScanRandom = async () => {
    if (scanning || tuning) return;
    setScanning(true);
    setError(null);
    try {
      const res = await apiClient.getRandomRadioStation(serverBaseUrl, token);
      if (res.station) {
        onTuneStation(res.station);
      } else {
        setError("Nie znaleziono losowej stacji.");
      }
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się wylosować stacji.",
      );
    } finally {
      setScanning(false);
    }
  };

  const currentStation = room.radioStation;
  const displayed = query.trim().length > 0 ? results : presets;

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        gap: 6,
        overflow: "hidden",
      }}
    >
      {/* Compact search + SCAN row (map toggle button moved to top LCD history panel) */}
      <div style={{ display: "flex", gap: 5, alignItems: "center", flexShrink: 0 }}>
        <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
          <input
            type="text"
            className="hw-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Szukaj stacji (np. Kaszëbë, Kaaos, rock)..."
            style={{
              width: "100%",
              padding: "4px 22px 4px 8px",
              fontSize: 10.5,
              boxSizing: "border-box",
            }}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Wyczyść wyszukiwanie"
              style={{
                position: "absolute",
                right: 4,
                top: "50%",
                transform: "translateY(-50%)",
                background: "none",
                border: "none",
                color: "#9aa2ab",
                cursor: "pointer",
                fontSize: 13,
                padding: "0 3px",
              }}
            >
              ×
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => void handleScanRandom()}
          disabled={scanning || tuning}
          title="Wylosuj stację i przełącz kanał"
          style={{
            padding: "4px 8px",
            borderRadius: 3,
            fontSize: 9.5,
            fontFamily: "var(--hw-font-mono)",
            fontWeight: 700,
            cursor: scanning || tuning ? "wait" : "pointer",
            backgroundColor: "rgba(245, 166, 35, 0.16)",
            border: "1px solid rgba(245, 166, 35, 0.55)",
            color: "#ffd27d",
            flexShrink: 0,
            whiteSpace: "nowrap",
          }}
        >
          {scanning ? "..." : "⟳ SCAN"}
        </button>
      </div>

      {/* Compact station list */}
      <div
        className="hw-lcd-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 3,
          padding: 4,
          borderRadius: 3,
          backgroundColor: "rgba(0, 0, 0, 0.28)",
          border: "1px solid rgba(107, 228, 255, 0.16)",
        }}
      >
        {loading ? (
          <span className="hw-lcd-dim" style={{ fontSize: 10, padding: 6 }}>
            Szukam stacji...
          </span>
        ) : displayed.length === 0 ? (
          <span className="hw-lcd-dim" style={{ fontSize: 10, padding: 6 }}>
            {query.trim() ? "Brak wyników." : "Brak polecanych stacji."}
          </span>
        ) : (
          displayed.map((station) => {
            const isPlaying = currentStation?.streamUrl === station.streamUrl;
            return (
              <div
                key={`${station.stationUuid ?? station.streamUrl}-${station.name}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  padding: "3px 6px",
                  borderRadius: 3,
                  backgroundColor: isPlaying
                    ? "rgba(107, 228, 255, 0.16)"
                    : "rgba(255, 255, 255, 0.025)",
                  border: isPlaying
                    ? "1px solid rgba(107, 228, 255, 0.62)"
                    : "1px solid rgba(255, 255, 255, 0.06)",
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 10.5,
                      fontWeight: isPlaying ? 700 : 500,
                      color: isPlaying ? "#e4fbff" : "#d6dce2",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {station.name}
                  </div>
                  <div
                    style={{
                      fontSize: 8.5,
                      color: isPlaying ? "#8be4ff" : "#8b939c",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {[
                      station.countryCode,
                      station.codec,
                      station.bitrate ? `${station.bitrate}k` : null,
                      station.tags.slice(0, 2).join(", "),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={tuning || isPlaying}
                  onClick={() => onTuneStation(station)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    padding: "2px 6px",
                    borderRadius: 3,
                    fontSize: 9,
                    fontFamily: "var(--hw-font-mono)",
                    fontWeight: 700,
                    cursor: isPlaying ? "default" : tuning ? "wait" : "pointer",
                    backgroundColor: isPlaying
                      ? "rgba(56, 217, 119, 0.2)"
                      : "rgba(107, 228, 255, 0.14)",
                    border: isPlaying
                      ? "1px solid rgba(56, 217, 119, 0.55)"
                      : "1px solid rgba(107, 228, 255, 0.45)",
                    color: isPlaying ? "#86efac" : "#b5f2ff",
                    flexShrink: 0,
                  }}
                >
                  {isPlaying ? (
                    <>
                      <StopIcon size={7} />
                      <span>Gra</span>
                    </>
                  ) : (
                    <>
                      <PlayIcon size={7} />
                      <span>Graj</span>
                    </>
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>

      {error && (
        <div className="hw-error-box" style={{ flexShrink: 0, fontSize: 9.5, padding: "4px 6px" }}>
          {error}
        </div>
      )}
    </div>
  );
});
