import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  RadioCountrySummary,
  RadioStation,
  RadioStationOrder,
  RadioTagSummary,
} from "@media-share/shared";
import { apiClient, ApiClientError } from "../services/apiClient";
import { nativeBridge } from "../services/nativeBridge";
import { isDesktopTauri } from "../services/platform";
import { radioPlayer, type RadioStreamStatus } from "../services/radioPlayer";
import { soundEffects } from "../services/soundEffects";
import { LedPip } from "./hardware/LedPip";
import { PlayIcon, RadioSignalIcon, StopIcon } from "./hardware/RadioIcons";
import { TactileKey } from "./hardware/TactileKey";
import { RadioMapHologram } from "./RadioMapHologram";

export interface RadioStationPickerProps {
  serverBaseUrl: string;
  token: string;
  selected: RadioStation | null;
  onSelect: (station: RadioStation) => void;
  fillHeight?: boolean;
  autoOpenMap?: boolean;
}

type TunerTab = "presets" | "genres" | "countries" | "trending";

const PAGE_SIZE = 25;

const CURATED_GENRES: readonly { tag: string; label: string }[] = [
  { tag: "lofi", label: "Lo-fi" },
  { tag: "rock", label: "Rock" },
  { tag: "pop", label: "Pop" },
  { tag: "electronic", label: "Elektronika" },
  { tag: "jazz", label: "Jazz" },
  { tag: "synthwave", label: "Synthwave" },
  { tag: "chillout", label: "Chill" },
  { tag: "80s", label: "80s" },
  { tag: "90s", label: "90s" },
  { tag: "news", label: "News" },
  { tag: "hiphop", label: "Hip-Hop" },
  { tag: "ambient", label: "Ambient" },
  { tag: "classical", label: "Klasyczna" },
  { tag: "metal", label: "Metal" },
];

export function RadioStationPicker({
  serverBaseUrl,
  token,
  selected,
  onSelect,
  fillHeight = false,
  autoOpenMap = false,
}: RadioStationPickerProps) {
  const [tab, setTab] = useState<TunerTab>("presets");
  const [region, setRegion] = useState<"PL" | "ALL">("PL");
  const [query, setQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState<string>("");
  const [selectedCountry, setSelectedCountry] = useState<RadioCountrySummary | null>(null);
  const [countryFilter, setCountryFilter] = useState("");
  const [trendingOrder, setTrendingOrder] = useState<RadioStationOrder>("clicktrend");

  const [presets, setPresets] = useState<RadioStation[]>([]);
  const [tags, setTags] = useState<RadioTagSummary[]>([]);
  const [countries, setCountries] = useState<RadioCountrySummary[]>([]);
  const [results, setResults] = useState<RadioStation[]>([]);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewStatus, setPreviewStatus] = useState<RadioStreamStatus>("idle");

  const [showCustom, setShowCustom] = useState(false);
  const [customName, setCustomName] = useState("");
  const [customUrl, setCustomUrl] = useState("");

  const [mapOpen, setMapOpen] = useState(false);
  const mapOpenRef = useRef(false);
  mapOpenRef.current = mapOpen;
  const autoOpenedRef = useRef(false);

  const desktopTauri = isDesktopTauri();
  const [dockedMapSupported, setDockedMapSupported] = useState<boolean | null>(
    desktopTauri ? null : false,
  );

  useEffect(() => {
    if (!desktopTauri) {
      setDockedMapSupported(false);
      return;
    }
    let cancelled = false;
    void nativeBridge.isDockedRadioMapSupported().then((ok) => {
      if (!cancelled) {
        setDockedMapSupported(ok);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [desktopTauri]);

  const useDockedMap = dockedMapSupported === true;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    if (!useDockedMap || !autoOpenMap || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    const chassisTop = Math.max(
      0,
      Math.round(document.querySelector(".hw-wt-chassis")?.getBoundingClientRect().top ?? 58),
    );
    setMapOpen(true);
    soundEffects.playHologramIn();
    void nativeBridge.openRadioMapOverlay({
      serverBaseUrl,
      token,
      selectedStationUrl: selected?.streamUrl ?? null,
      previewUrl,
      previewStatus,
      initialCountryCode: selectedCountry?.code ?? (region === "PL" ? "PL" : null),
      initialTag: selectedTag || null,
      chassisTopOffsetLogical: chassisTop,
      mode: "picker",
    });
  }, [
    useDockedMap,
    autoOpenMap,
    serverBaseUrl,
    token,
    selected?.streamUrl,
    previewUrl,
    previewStatus,
    selectedCountry?.code,
    region,
    selectedTag,
  ]);

  useEffect(() => {
    const unsub = radioPlayer.subscribe((snap) => {
      setPreviewUrl(snap.previewUrl);
      setPreviewStatus(snap.previewStatus);
    });
    return () => {
      unsub();
      radioPlayer.stopPreview();
      if (desktopTauri) {
        void nativeBridge.closeRadioMapOverlay();
      }
    };
  }, [desktopTauri]);

  // Listen to actions coming back from the docked Tauri hologram map window
  useEffect(() => {
    if (!desktopTauri) return;
    const unsub = nativeBridge.onRadioMapAction((action) => {
      if (action.type === "select") {
        onSelectRef.current(action.station);
      } else if (action.type === "preview") {
        radioPlayer.startPreview(action.streamUrl);
      } else if (action.type === "stop_preview") {
        radioPlayer.stopPreview();
      } else if (action.type === "close") {
        setMapOpen(false);
        soundEffects.playHologramOut();
        void nativeBridge.closeRadioMapOverlay();
      }
    });
    return unsub;
  }, [desktopTauri]);

  // Keep docked Tauri hologram synced with picker state
  useEffect(() => {
    if (!useDockedMap || !mapOpen) return;
    const chassisTop = Math.max(
      0,
      Math.round(document.querySelector(".hw-wt-chassis")?.getBoundingClientRect().top ?? 58),
    );
    void nativeBridge.syncRadioMapOverlay({
      serverBaseUrl,
      token,
      selectedStationUrl: selected?.streamUrl ?? null,
      previewUrl,
      previewStatus,
      initialCountryCode: selectedCountry?.code ?? (region === "PL" ? "PL" : null),
      initialTag: selectedTag || null,
      chassisTopOffsetLogical: chassisTop,
      mode: "picker",
    });
  }, [
    useDockedMap,
    mapOpen,
    serverBaseUrl,
    token,
    selected?.streamUrl,
    previewUrl,
    previewStatus,
    selectedCountry?.code,
    region,
    selectedTag,
  ]);

  // Load presets once
  useEffect(() => {
    let cancelled = false;
    apiClient
      .getRadioPresets(serverBaseUrl, token)
      .then((res) => {
        if (!cancelled) {
          setPresets(res.stations);
        }
      })
      .catch(() => {
        // Optional shortcut list
      });
    return () => {
      cancelled = true;
    };
  }, [serverBaseUrl, token]);

  // Lazy-load dynamic tags & countries when those tabs open
  useEffect(() => {
    if (tab !== "genres" || tags.length > 0) return;
    let cancelled = false;
    apiClient
      .getRadioTags(serverBaseUrl, token)
      .then((res) => {
        if (!cancelled) setTags(res.tags);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tab, tags.length, serverBaseUrl, token]);

  useEffect(() => {
    if (tab !== "countries" || countries.length > 0) return;
    let cancelled = false;
    apiClient
      .getRadioCountries(serverBaseUrl, token)
      .then((res) => {
        if (!cancelled) setCountries(res.countries);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tab, countries.length, serverBaseUrl, token]);

  // Compute effective search query parameters
  const trimmedQuery = query.trim();
  const shouldFetchSearch =
    trimmedQuery.length > 0 ||
    (tab === "presets" && region === "ALL") ||
    (tab === "genres" && selectedTag.length > 0) ||
    (tab === "countries" && selectedCountry !== null) ||
    tab === "trending";

  const activeCountryCode =
    tab === "countries"
      ? selectedCountry?.code
      : tab === "presets"
        ? region === "PL"
          ? "PL"
          : undefined
        : undefined;

  const activeTag = tab === "genres" && selectedTag ? selectedTag : undefined;
  const activeOrder: RadioStationOrder =
    tab === "trending" ? trendingOrder : "clickcount";

  useEffect(() => {
    if (!shouldFetchSearch) {
      setResults([]);
      setHasMore(false);
      setOffset(0);
      setError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(null);
      setOffset(0);
      try {
        const res = await apiClient.searchRadioStations(serverBaseUrl, token, {
          q: trimmedQuery || undefined,
          countryCode: activeCountryCode,
          tag: activeTag,
          order: activeOrder,
          offset: 0,
          limit: PAGE_SIZE,
        });
        if (!cancelled) {
          setResults(res.stations);
          setHasMore(res.stations.length >= PAGE_SIZE);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof ApiClientError
              ? err.message
              : "Nie udało się pobrać listy stacji radiowych.",
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    shouldFetchSearch,
    trimmedQuery,
    activeCountryCode,
    activeTag,
    activeOrder,
    serverBaseUrl,
    token,
  ]);

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore) return;
    const nextOffset = offset + PAGE_SIZE;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await apiClient.searchRadioStations(serverBaseUrl, token, {
        q: trimmedQuery || undefined,
        countryCode: activeCountryCode,
        tag: activeTag,
        order: activeOrder,
        offset: nextOffset,
        limit: PAGE_SIZE,
      });
      setResults((prev) => {
        const seen = new Set(prev.map((s) => s.streamUrl.toLowerCase()));
        const appended = res.stations.filter(
          (s) => !seen.has(s.streamUrl.toLowerCase()),
        );
        return [...prev, ...appended];
      });
      setOffset(nextOffset);
      setHasMore(res.stations.length >= PAGE_SIZE);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się załadować kolejnych stacji.",
      );
    } finally {
      setLoadingMore(false);
    }
  };

  const handleScanRandom = async () => {
    if (scanning) return;
    setScanning(true);
    setError(null);
    try {
      const res = await apiClient.getRandomRadioStation(serverBaseUrl, token, {
        countryCode: activeCountryCode,
        tag: activeTag,
      });
      if (!res.station) {
        setError("Nie znaleziono losowej stacji dla wybranych filtrów.");
        return;
      }
      onSelect(res.station);
      radioPlayer.startPreview(res.station.streamUrl);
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

  const handleToggleMap = useCallback(() => {
    if (mapOpen) {
      setMapOpen(false);
      soundEffects.playHologramOut();
      if (desktopTauri) {
        void nativeBridge.closeRadioMapOverlay();
      }
    } else {
      setMapOpen(true);
      soundEffects.playHologramIn();
      if (useDockedMap) {
        const chassisTop = Math.max(
          0,
          Math.round(document.querySelector(".hw-wt-chassis")?.getBoundingClientRect().top ?? 58),
        );
        void nativeBridge.openRadioMapOverlay({
          serverBaseUrl,
          token,
          selectedStationUrl: selected?.streamUrl ?? null,
          previewUrl,
          previewStatus,
          initialCountryCode: selectedCountry?.code ?? (region === "PL" ? "PL" : null),
          initialTag: selectedTag || null,
          chassisTopOffsetLogical: chassisTop,
          mode: "picker",
        });
      }
    }
  }, [
    mapOpen,
    desktopTauri,
    useDockedMap,
    serverBaseUrl,
    token,
    selected?.streamUrl,
    previewUrl,
    previewStatus,
    selectedCountry?.code,
    region,
    selectedTag,
  ]);

  const handleTogglePreview = (url: string) => {
    if (previewUrl === url) {
      radioPlayer.stopPreview();
    } else {
      radioPlayer.startPreview(url);
    }
  };

  const handleApplyCustom = () => {
    const name = customName.trim();
    const url = customUrl.trim();
    if (!name || !/^https?:\/\//i.test(url)) {
      setError("Podaj nazwę stacji oraz poprawny adres http:// lub https://.");
      return;
    }
    setError(null);
    onSelect({
      stationUuid: null,
      name,
      streamUrl: url,
      homepageUrl: null,
      faviconUrl: null,
      countryCode: null,
      country: null,
      tags: ["custom"],
      codec: null,
      bitrate: null,
    });
  };

  const combinedGenres = useMemo(() => {
    const seen = new Set(CURATED_GENRES.map((g) => g.tag));
    const extras = tags
      .filter((t) => !seen.has(t.name))
      .slice(0, 18)
      .map((t) => ({ tag: t.name, label: t.name }));
    return [...CURATED_GENRES, ...extras];
  }, [tags]);

  const filteredCountries = useMemo(() => {
    const needle = countryFilter.trim().toLowerCase();
    if (!needle) return countries;
    return countries.filter(
      (c) =>
        c.name.toLowerCase().includes(needle) ||
        c.code.toLowerCase().includes(needle),
    );
  }, [countries, countryFilter]);

  const displayedStations = shouldFetchSearch ? results : presets;
  const showCountryGrid = tab === "countries" && !selectedCountry && trimmedQuery.length === 0;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 7,
        ...(fillHeight ? { flex: 1, minHeight: 0 } : {}),
      }}
    >
      {/* Search + SCAN + MAPA bar */}
      <div style={{ display: "flex", gap: 5, alignItems: "center", flexShrink: 0 }}>
        <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
          <input
            type="text"
            className="hw-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Szukaj stacji (np. Kaszëbë, lo-fi)..."
            style={{ width: "100%", paddingRight: query ? 22 : undefined, boxSizing: "border-box" }}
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
          disabled={scanning}
          title="Wylosuj działającą stację i włącz odsłuch"
          style={{
            padding: "5px 8px",
            borderRadius: 3,
            fontSize: 10,
            fontFamily: "var(--hw-font-mono)",
            fontWeight: 700,
            cursor: scanning ? "wait" : "pointer",
            backgroundColor: "rgba(245, 166, 35, 0.16)",
            border: "1px solid rgba(245, 166, 35, 0.55)",
            color: "#ffd27d",
            flexShrink: 0,
            whiteSpace: "nowrap",
          }}
        >
          {scanning ? "..." : "⟳ SCAN"}
        </button>

        {dockedMapSupported === false && (
          <button
            type="button"
            onClick={handleToggleMap}
            aria-pressed={mapOpen}
            title="Otwórz hologramową mapę stacji radiowych"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              padding: "5px 8px",
              borderRadius: 3,
              fontSize: 10,
              fontFamily: "var(--hw-font-mono)",
              fontWeight: 700,
              cursor: "pointer",
              backgroundColor: mapOpen
                ? "rgba(107, 228, 255, 0.22)"
                : "rgba(56, 217, 150, 0.12)",
              border: mapOpen
                ? "1px solid rgba(107, 228, 255, 0.72)"
                : "1px solid rgba(56, 217, 150, 0.45)",
              color: mapOpen ? "#b5f2ff" : "#86efac",
              flexShrink: 0,
              whiteSpace: "nowrap",
            }}
          >
            <LedPip state={mapOpen ? "green" : "off"} />
            <span>MAPA</span>
          </button>
        )}
      </div>

      {/* Discovery Tabs */}
      <div
        className="hw-radio-picker-tabs"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          gap: 4,
          flexShrink: 0,
        }}
      >
        {(
          [
            { id: "presets", label: "Polecane" },
            { id: "genres", label: "Gatunki" },
            { id: "countries", label: "Kraje" },
            { id: "trending", label: "Trending" },
          ] as const
        ).map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              style={{
                padding: "4px 4px",
                borderRadius: 3,
                fontSize: 9.5,
                fontFamily: "var(--hw-font-mono)",
                fontWeight: 700,
                cursor: "pointer",
                backgroundColor: active
                  ? "rgba(56, 217, 119, 0.18)"
                  : "rgba(255, 255, 255, 0.035)",
                border: active
                  ? "1px solid rgba(56, 217, 119, 0.6)"
                  : "1px solid rgba(255, 255, 255, 0.1)",
                color: active ? "#86efac" : "#9aa2ab",
              }}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Sub-controls per tab */}
      {tab === "presets" && (
        <div style={{ display: "flex", gap: 4, alignItems: "center", flexShrink: 0 }}>
          <button
            type="button"
            onClick={() => setRegion("PL")}
            style={{
              padding: "3px 8px",
              borderRadius: 3,
              fontSize: 9.5,
              fontFamily: "var(--hw-font-mono)",
              fontWeight: 700,
              cursor: "pointer",
              backgroundColor: region === "PL" ? "rgba(56, 217, 119, 0.2)" : "rgba(255,255,255,0.04)",
              border: region === "PL" ? "1px solid rgba(56, 217, 119, 0.6)" : "1px solid rgba(255,255,255,0.12)",
              color: region === "PL" ? "#86efac" : "#9aa2ab",
            }}
          >
            PL
          </button>
          <button
            type="button"
            onClick={() => setRegion("ALL")}
            style={{
              padding: "3px 8px",
              borderRadius: 3,
              fontSize: 9.5,
              fontFamily: "var(--hw-font-mono)",
              fontWeight: 700,
              cursor: "pointer",
              backgroundColor: region === "ALL" ? "rgba(107, 228, 255, 0.18)" : "rgba(255,255,255,0.04)",
              border: region === "ALL" ? "1px solid rgba(107, 228, 255, 0.55)" : "1px solid rgba(255,255,255,0.12)",
              color: region === "ALL" ? "#6be4ff" : "#9aa2ab",
            }}
          >
            Świat (TOP)
          </button>
        </div>
      )}

      {tab === "genres" && (
        <div
          className="hw-lcd-scroll"
          style={{
            display: "flex",
            gap: 4,
            overflowX: "auto",
            paddingBottom: 2,
            flexShrink: 0,
          }}
        >
          {combinedGenres.map((g) => {
            const active = selectedTag === g.tag;
            return (
              <button
                key={g.tag}
                type="button"
                onClick={() => setSelectedTag(active ? "" : g.tag)}
                style={{
                  padding: "3px 7px",
                  borderRadius: 3,
                  fontSize: 9.5,
                  fontFamily: "var(--hw-font-mono)",
                  whiteSpace: "nowrap",
                  cursor: "pointer",
                  flexShrink: 0,
                  backgroundColor: active
                    ? "rgba(107, 228, 255, 0.2)"
                    : "rgba(255, 255, 255, 0.04)",
                  border: active
                    ? "1px solid rgba(107, 228, 255, 0.65)"
                    : "1px solid rgba(255, 255, 255, 0.12)",
                  color: active ? "#b5f2ff" : "#b8c0c8",
                }}
              >
                {g.label}
              </button>
            );
          })}
        </div>
      )}

      {tab === "countries" && selectedCountry && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexShrink: 0 }}>
          <span style={{ fontSize: 10, color: "#6be4ff" }}>
            Kraj: <strong>{selectedCountry.code}</strong> · {selectedCountry.name}
          </span>
          <button
            type="button"
            onClick={() => setSelectedCountry(null)}
            style={{
              background: "none",
              border: "none",
              color: "#86efac",
              fontFamily: "var(--hw-font-mono)",
              fontSize: 9.5,
              cursor: "pointer",
              padding: 0,
              textDecoration: "underline",
            }}
          >
            ← Zmień kraj
          </button>
        </div>
      )}

      {tab === "trending" && (
        <div style={{ display: "flex", gap: 4, alignItems: "center", flexShrink: 0 }}>
          {(
            [
              { id: "clicktrend", label: "Na fali" },
              { id: "votes", label: "Najwyżej oceniane" },
              { id: "bitrate", label: "Jakość (kbps)" },
            ] as const
          ).map((opt) => {
            const active = trendingOrder === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTrendingOrder(opt.id)}
                style={{
                  padding: "3px 7px",
                  borderRadius: 3,
                  fontSize: 9.5,
                  fontFamily: "var(--hw-font-mono)",
                  cursor: "pointer",
                  backgroundColor: active
                    ? "rgba(245, 166, 35, 0.18)"
                    : "rgba(255, 255, 255, 0.04)",
                  border: active
                    ? "1px solid rgba(245, 166, 35, 0.55)"
                    : "1px solid rgba(255, 255, 255, 0.12)",
                  color: active ? "#ffd27d" : "#9aa2ab",
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Main list area: Country grid OR Stations */}
      <div
        className="hw-lcd-scroll"
        style={{
          ...(fillHeight ? { flex: 1, minHeight: 160 } : { maxHeight: 210 }),
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 3,
          padding: 4,
          borderRadius: 3,
          backgroundColor: "rgba(0, 0, 0, 0.28)",
          border: "1px solid rgba(255, 255, 255, 0.08)",
        }}
      >
        {showCountryGrid ? (
          <>
            <input
              type="text"
              className="hw-input"
              value={countryFilter}
              onChange={(e) => setCountryFilter(e.target.value)}
              placeholder="Filtruj kraje (np. Poland, JP, DE)..."
              style={{ marginBottom: 4, fontSize: 10.5 }}
            />
            {countries.length === 0 ? (
              <span className="hw-lcd-dim" style={{ fontSize: 10.5, padding: 6 }}>
                Ładuję listę krajów...
              </span>
            ) : (
              <div
                className="hw-radio-picker-countries"
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 4,
                }}
              >
                {filteredCountries.map((c) => (
                  <button
                    key={c.code}
                    type="button"
                    onClick={() => setSelectedCountry(c)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 4,
                      padding: "5px 6px",
                      borderRadius: 3,
                      backgroundColor: "rgba(255, 255, 255, 0.03)",
                      border: "1px solid rgba(255, 255, 255, 0.08)",
                      color: "#d6dce2",
                      fontSize: 10,
                      fontFamily: "var(--hw-font-mono)",
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <strong style={{ color: "#6be4ff" }}>{c.code}</strong> {c.name}
                    </span>
                    <span style={{ fontSize: 8.5, color: "#7f8791", flexShrink: 0 }}>
                      {c.stationCount}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : loading ? (
          <span className="hw-lcd-dim" style={{ fontSize: 10.5, padding: 6 }}>
            Szukam stacji w Radio Browser...
          </span>
        ) : tab === "genres" && !selectedTag && trimmedQuery.length === 0 ? (
          <span className="hw-lcd-dim" style={{ fontSize: 10.5, padding: 6 }}>
            Wybierz gatunek powyżej lub użyj przycisku ⟳ SCAN.
          </span>
        ) : displayedStations.length === 0 ? (
          <span className="hw-lcd-dim" style={{ fontSize: 10.5, padding: 6 }}>
            {trimmedQuery ? "Brak wyników dla podanego zapytania." : "Brak stacji."}
          </span>
        ) : (
          <>
            {displayedStations.map((station) => {
              const isSelected = selected?.streamUrl === station.streamUrl;
              const isPreviewing = previewUrl === station.streamUrl;
              return (
                <div
                  key={`${station.stationUuid ?? station.streamUrl}-${station.name}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "4px 6px",
                    borderRadius: 3,
                    backgroundColor: isSelected
                      ? "rgba(56, 217, 119, 0.14)"
                      : "rgba(255, 255, 255, 0.025)",
                    border: isSelected
                      ? "1px solid rgba(56, 217, 119, 0.55)"
                      : "1px solid rgba(255, 255, 255, 0.06)",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onSelect(station)}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      background: "none",
                      border: "none",
                      textAlign: "left",
                      padding: 0,
                      cursor: "pointer",
                      color: isSelected ? "#86efac" : "#d6dce2",
                      fontFamily: "var(--hw-font-sans)",
                      fontSize: 11,
                    }}
                  >
                    <div
                      style={{
                        fontWeight: isSelected ? 700 : 500,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {station.name}
                    </div>
                    <div
                      style={{
                        fontSize: 9,
                        color: "#8b939c",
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
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTogglePreview(station.streamUrl)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      width: 24,
                      height: 22,
                      background: isPreviewing
                        ? "rgba(107, 228, 255, 0.18)"
                        : "rgba(255,255,255,0.06)",
                      border: isPreviewing
                        ? "1px solid rgba(107, 228, 255, 0.55)"
                        : "1px solid rgba(255,255,255,0.12)",
                      borderRadius: 3,
                      color: isPreviewing ? "#6be4ff" : "#c8d0d8",
                      fontFamily: "var(--hw-font-mono)",
                      fontSize: 9.5,
                      padding: 0,
                      cursor: "pointer",
                      flexShrink: 0,
                    }}
                    aria-label={isPreviewing ? "Zatrzymaj podgląd" : "Odsłuchaj stację"}
                    title={isPreviewing ? "Zatrzymaj podgląd" : "Odsłuchaj stację"}
                  >
                    {isPreviewing ? (
                      previewStatus === "connecting" || previewStatus === "buffering" ? (
                        "..."
                      ) : (
                        <StopIcon size={8} />
                      )
                    ) : (
                      <PlayIcon size={8} />
                    )}
                  </button>
                </div>
              );
            })}

            {shouldFetchSearch && hasMore && (
              <button
                type="button"
                onClick={() => void handleLoadMore()}
                disabled={loadingMore}
                style={{
                  marginTop: 4,
                  padding: "5px 8px",
                  borderRadius: 3,
                  border: "1px solid rgba(107, 228, 255, 0.35)",
                  backgroundColor: "rgba(107, 228, 255, 0.08)",
                  color: "#6be4ff",
                  fontFamily: "var(--hw-font-mono)",
                  fontSize: 10,
                  cursor: loadingMore ? "wait" : "pointer",
                }}
              >
                {loadingMore ? "Ładuję..." : "Załaduj więcej"}
              </button>
            )}
          </>
        )}
      </div>

      {/* Collapsible custom stream URL */}
      <div style={{ flexShrink: 0 }}>
        <button
          type="button"
          onClick={() => setShowCustom((v) => !v)}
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
          {showCustom ? "▾ Ukryj własny URL streamu" : "▸ Własny adres streamu (URL)"}
        </button>
        {showCustom && (
          <div style={{ display: "flex", flexDirection: "column", gap: 5, marginTop: 6 }}>
            <input
              type="text"
              className="hw-input"
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
              placeholder="Nazwa stacji (np. Moje Radio)"
              maxLength={120}
            />
            <div style={{ display: "flex", gap: 6 }}>
              <input
                type="url"
                className="hw-input"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="https://stream.example.com/radio.mp3"
                style={{ flex: 1, minWidth: 0 }}
              />
              <TactileKey
                type="button"
                onClick={handleApplyCustom}
                style={{ minHeight: 28, padding: "0 10px", fontSize: 10 }}
              >
                Użyj
              </TactileKey>
            </div>
          </div>
        )}
      </div>

      {/* Pinned selected station bar */}
      {selected && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "6px 8px",
            borderRadius: 3,
            backgroundColor: "rgba(56, 217, 119, 0.12)",
            border: "1px solid rgba(56, 217, 119, 0.5)",
            fontSize: 11,
            color: "#d6ffe6",
            flexShrink: 0,
          }}
        >
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              style={{
                fontWeight: 700,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                display: "flex",
                alignItems: "center",
                gap: 5,
              }}
            >
              <RadioSignalIcon size={11} />
              <span>{selected.name}</span>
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
                selected.countryCode,
                selected.codec,
                selected.bitrate ? `${selected.bitrate} kbps` : null,
              ]
                .filter(Boolean)
                .join(" · ") || selected.streamUrl}
            </div>
          </div>
          <button
            type="button"
            onClick={() => handleTogglePreview(selected.streamUrl)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              background: "rgba(56, 217, 119, 0.2)",
              border: "1px solid rgba(56, 217, 119, 0.55)",
              borderRadius: 3,
              color: "#d6ffe6",
              fontSize: 10,
              fontFamily: "var(--hw-font-mono)",
              padding: "2px 7px",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            {previewUrl === selected.streamUrl ? (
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
        </div>
      )}

      {error && <div className="hw-error-box" style={{ flexShrink: 0 }}>{error}</div>}

      {/* Inline fullscreen hologram map fallback for Linux Wayland / Android / Web */}
      {dockedMapSupported === false && mapOpen && (
        <RadioMapHologram
          serverBaseUrl={serverBaseUrl}
          token={token}
          selectedStationUrl={selected?.streamUrl ?? null}
          previewUrl={previewUrl}
          previewStatus={previewStatus}
          dockSide="fullscreen"
          initialCountryCode={selectedCountry?.code ?? (region === "PL" ? "PL" : null)}
          initialTag={selectedTag || null}
          onSelectStation={(st) => {
            onSelect(st);
          }}
          onPreviewStation={(url) => radioPlayer.startPreview(url)}
          onStopPreview={() => radioPlayer.stopPreview()}
          onClose={() => {
            setMapOpen(false);
            soundEffects.playHologramOut();
          }}
        />
      )}
    </div>
  );
}
