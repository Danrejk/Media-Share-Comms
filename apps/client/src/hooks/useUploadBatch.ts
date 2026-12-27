import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
  MIN_VOICE_DURATION_SEC,
} from "@media-share/shared";
import type { RoomSummary } from "@media-share/shared";
import { ApiClientError, apiClient } from "../services/apiClient";
import { nativeBridge } from "../services/nativeBridge";
import { clampImageDisplaySec } from "../utils/mediaLimits";
import {
  classifyUploadKind,
  fileNameFromPath,
  isImageUploadFile,
  stripFileExtension,
  validateUploadFileSize,
  type UploadBatchItem,
  type UploadBatchKind,
} from "../utils/uploadBatch";

interface UseUploadBatchArgs {
  serverBaseUrl: string;
  token: string | null;
}

interface RoomLimits {
  maxClipSec: number;
  maxVoiceSec: number;
}

function resolveRoomLimits(room: RoomSummary): RoomLimits {
  const maxClipSec = Math.max(
    MIN_VIDEO_DURATION_SEC,
    Math.min(
      MAX_VIDEO_DURATION_SEC,
      room.maxClipSec ?? MAX_VIDEO_DURATION_SEC,
    ),
  );
  const maxVoiceSec = Math.max(
    MIN_VOICE_DURATION_SEC,
    Math.min(
      MAX_VOICE_DURATION_SEC,
      room.maxVoiceSec ?? MAX_VOICE_DURATION_SEC,
    ),
  );
  return { maxClipSec, maxVoiceSec };
}

const DONE_AUTO_REMOVE_MS = 4000;

export function useUploadBatch({ serverBaseUrl, token }: UseUploadBatchArgs) {
  const [items, setItems] = useState<UploadBatchItem[]>([]);
  const [roomLimitsByRoom, setRoomLimitsByRoom] = useState<
    Record<string, RoomLimits>
  >({});
  const nextIdRef = useRef(0);
  const inFlightRef = useRef<Set<string>>(new Set());
  const doneTimersRef = useRef<Map<string, number>>(new Map());

  const enqueueFiles = useCallback((files: File[], room: RoomSummary) => {
    if (files.length === 0) {
      return;
    }
    const limits = resolveRoomLimits(room);
    const stamp = Date.now();
    const nextItems: UploadBatchItem[] = files.map((file) => {
      nextIdRef.current += 1;
      return {
        id: `batch-${stamp}-${nextIdRef.current}`,
        roomId: room.id,
        name: file.name,
        title: stripFileExtension(file.name).slice(0, 255),
        kind: classifyUploadKind(file.name, file.type),
        file,
        size: file.size,
        status: "pending",
      };
    });
    setRoomLimitsByRoom((prev) => ({ ...prev, [room.id]: limits }));
    setItems((prev) => [...prev, ...nextItems]);
  }, []);

  const enqueuePaths = useCallback((paths: string[], room: RoomSummary) => {
    const cleaned = paths.filter((path) => path.trim().length > 0);
    if (cleaned.length === 0) {
      return;
    }
    const limits = resolveRoomLimits(room);
    const stamp = Date.now();
    const nextItems: UploadBatchItem[] = cleaned.map((rawPath) => {
      nextIdRef.current += 1;
      const path = rawPath.trim();
      const name = fileNameFromPath(path);
      return {
        id: `batch-${stamp}-${nextIdRef.current}`,
        roomId: room.id,
        name,
        title: stripFileExtension(name).slice(0, 255),
        kind: classifyUploadKind(name),
        sourcePath: path,
        status: "pending",
      };
    });
    setRoomLimitsByRoom((prev) => ({ ...prev, [room.id]: limits }));
    setItems((prev) => [...prev, ...nextItems]);
  }, []);

  const removeItem = useCallback((id: string) => {
    setItems((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.status === "uploading") {
        return prev;
      }
      return prev.filter((item) => item.id !== id);
    });
  }, []);

  const retryItem = useCallback((id: string) => {
    setItems((prev) =>
      prev.map((item) =>
        item.id === id && item.status === "error"
          ? { ...item, status: "pending", error: undefined }
          : item,
      ),
    );
  }, []);

  const clearAll = useCallback(() => {
    for (const timer of doneTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    doneTimersRef.current.clear();
    inFlightRef.current.clear();
    setItems([]);
  }, []);

  useEffect(() => {
    return () => {
      for (const timer of doneTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      doneTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!token) {
      return;
    }
    if (inFlightRef.current.size > 0 || items.some((item) => item.status === "uploading")) {
      return;
    }
    const candidate = items.find((item) => item.status === "pending");
    if (!candidate) {
      return;
    }

    const candidateId = candidate.id;
    inFlightRef.current.add(candidateId);
    setItems((prev) =>
      prev.map((item) =>
        item.id === candidateId
          ? { ...item, status: "uploading", error: undefined }
          : item,
      ),
    );

    const runUpload = async () => {
      let file = candidate.file;
      let effectiveKind: UploadBatchKind = candidate.kind;
      try {
        if (!file && candidate.sourcePath) {
          file = await nativeBridge.readDroppedFile(candidate.sourcePath);
        }
        if (!file) {
          throw new Error("Nie udało się odczytać pliku do wysłania.");
        }
        const materializedFile: File = file;
        effectiveKind = classifyUploadKind(
          materializedFile.name,
          materializedFile.type,
        );
        const sizeError = validateUploadFileSize(
          effectiveKind,
          materializedFile.size,
        );
        if (sizeError) {
          throw new Error(sizeError);
        }
        const limits = roomLimitsByRoom[candidate.roomId] ?? {
          maxClipSec: MAX_VIDEO_DURATION_SEC,
          maxVoiceSec: MAX_VOICE_DURATION_SEC,
        };
        if (effectiveKind === "voice") {
          await apiClient.uploadVoiceMessage(serverBaseUrl, token, {
            file: materializedFile,
            roomId: candidate.roomId,
            source: "file",
            title: candidate.title,
            startSec: 0,
            endSec: limits.maxVoiceSec,
          });
        } else {
          const isImage = isImageUploadFile(
            materializedFile.name,
            materializedFile.type,
          );
          await apiClient.uploadMedia(serverBaseUrl, token, {
            file: materializedFile,
            roomId: candidate.roomId,
            source: "upload",
            title: candidate.title,
            ...(isImage
              ? { displaySec: clampImageDisplaySec(6) }
              : { startSec: 0, endSec: limits.maxClipSec }),
          });
        }
        setItems((prev) =>
          prev.map((item) =>
            item.id === candidateId
              ? {
                  ...item,
                  file: undefined,
                  kind: effectiveKind,
                  size: materializedFile.size,
                  status: "done",
                  error: undefined,
                }
              : item,
          ),
        );
        const doneTimer = window.setTimeout(() => {
          doneTimersRef.current.delete(candidateId);
          setItems((prev) => prev.filter((item) => item.id !== candidateId));
        }, DONE_AUTO_REMOVE_MS);
        doneTimersRef.current.set(candidateId, doneTimer);
      } catch (err) {
        const action = effectiveKind === "voice" ? "głosówki" : "pliku";
        const fallback = `Nie udało się wysłać ${action}.`;
        const message =
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error && err.message.trim().length > 0
              ? err.message
              : fallback;
        setItems((prev) =>
          prev.map((item) =>
            item.id === candidateId
              ? {
                  ...item,
                  file: item.file ?? file,
                  kind: effectiveKind,
                  status: "error",
                  error: message.trim().length > 0 ? message : fallback,
                }
              : item,
          ),
        );
      } finally {
        inFlightRef.current.delete(candidateId);
        setItems((prev) => [...prev]);
      }
    };

    void runUpload();
  }, [items, roomLimitsByRoom, serverBaseUrl, token]);

  return {
    items,
    enqueueFiles,
    enqueuePaths,
    removeItem,
    retryItem,
    clearAll,
  };
}
