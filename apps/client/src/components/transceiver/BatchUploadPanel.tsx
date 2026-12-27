import { memo } from "react";
import { isImageUploadFile, type UploadBatchItem } from "../../utils/uploadBatch";

export interface BatchUploadPanelProps {
  items: readonly UploadBatchItem[];
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}

function statusLabel(item: UploadBatchItem): string {
  switch (item.status) {
    case "pending":
      return "Oczekuje...";
    case "uploading":
      return "Wysyłanie...";
    case "done":
      return "Wysłano";
    case "error":
      return `Błąd: ${item.error ?? "nie udało się wysłać"}`;
  }
}

function statusColor(item: UploadBatchItem): string {
  switch (item.status) {
    case "done":
      return "#9de8b8";
    case "error":
      return "#ff9c95";
    default:
      return "var(--hw-amber-dim)";
  }
}

function kindLabel(item: UploadBatchItem): string {
  if (item.kind === "voice") {
    return "AUDIO";
  }
  return isImageUploadFile(item.name, item.file?.type) ? "OBRAZ" : "WIDEO";
}

export const BatchUploadPanel = memo(function BatchUploadPanel({
  items,
  onRemove,
  onRetry,
}: BatchUploadPanelProps) {
  if (items.length === 0) {
    return null;
  }
  const doneCount = items.filter((item) => item.status === "done").length;
  return (
    <section
      aria-label="Paczka wysyłania plików"
      style={{
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        gap: 3,
        padding: "4px 6px 5px",
        borderBottom: "1px solid rgba(245, 166, 35, 0.18)",
        backgroundColor: "rgba(5, 8, 6, 0.55)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          fontSize: 9,
          letterSpacing: "0.08em",
          textTransform: "uppercase",
          color: "#ffd27d",
          fontWeight: 700,
          flexShrink: 0,
        }}
      >
        <span>
          Paczka wysyłania · {doneCount}/{items.length}
        </span>
      </div>
      <div
        className="hw-lcd-scroll"
        style={{
          maxHeight: 72,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 2,
          paddingRight: 2,
        }}
      >
        {items.map((item) => (
          <div
            key={item.id}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              fontSize: 9.5,
              lineHeight: 1.25,
              minWidth: 0,
            }}
          >
            <span
              style={{
                flexShrink: 0,
                fontWeight: 700,
                color: "#c8d0d8",
                fontSize: 8.5,
                letterSpacing: "0.06em",
              }}
            >
              [{kindLabel(item)}]
            </span>
            <span
              title={item.name}
              style={{
                minWidth: 0,
                flex: 1,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                color: "#d6dce2",
              }}
            >
              {item.name}
            </span>
            <span
              style={{
                flexShrink: 0,
                maxWidth: "48%",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                color: statusColor(item),
              }}
              title={statusLabel(item)}
            >
              {statusLabel(item)}
            </span>
            {item.status === "error" && (
              <button
                type="button"
                onClick={() => onRetry(item.id)}
                style={{
                  flexShrink: 0,
                  background: "none",
                  border: "1px solid rgba(245, 166, 35, 0.45)",
                  borderRadius: 2,
                  color: "#ffd27d",
                  fontFamily: "var(--hw-font-mono)",
                  fontSize: 8.5,
                  padding: "0 4px",
                  cursor: "pointer",
                }}
              >
                Ponów
              </button>
            )}
            {item.status !== "uploading" && (
              <button
                type="button"
                aria-label={`Usuń ${item.name} z paczki`}
                title="Usuń z paczki"
                onClick={() => onRemove(item.id)}
                style={{
                  flexShrink: 0,
                  background: "none",
                  border: "none",
                  color: "var(--hw-silkscreen)",
                  fontFamily: "var(--hw-font-mono)",
                  fontSize: 11,
                  lineHeight: 1,
                  padding: "0 2px",
                  cursor: "pointer",
                }}
              >
                ×
              </button>
            )}
          </div>
        ))}
      </div>
    </section>
  );
});
