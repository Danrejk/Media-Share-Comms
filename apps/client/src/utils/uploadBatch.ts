import {
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_MB,
  MAX_VOICE_FILE_SIZE_BYTES,
  MAX_VOICE_FILE_SIZE_MB,
} from "@media-share/shared";
import type {
  MediaProcessingStage,
  MediaProcessingStatus,
} from "@media-share/shared";

export interface ActiveMediaJob {
  jobId: string;
  roomId: string;
  status: MediaProcessingStatus;
  stage?: MediaProcessingStage;
  title?: string;
  errorMessage?: string;
  updatedAtMs: number;
}

export type UploadBatchKind = "media" | "voice";
export type UploadBatchStatus =
  | "pending"
  | "uploading"
  | "done"
  | "error";

export interface UploadBatchItem {
  id: string;
  roomId: string;
  name: string;
  title: string;
  kind: UploadBatchKind;
  file?: File;
  sourcePath?: string;
  size?: number;
  status: UploadBatchStatus;
  error?: string;
}

const AUDIO_FILE_EXT_RE = /\.(mp3|wav|ogg|opus|m4a|flac|aac)$/i;
const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

export function fileNameFromPath(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  const last = parts[parts.length - 1]?.trim();
  return last && last.length > 0 ? last : "plik";
}

export function stripFileExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  if (idx <= 0) {
    return filename;
  }
  return filename.slice(0, idx);
}

export function isAudioUploadFile(name: string, mimeType?: string | null): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith("audio/")) {
    return true;
  }
  return AUDIO_FILE_EXT_RE.test(name);
}

export function isImageUploadFile(name: string, mimeType?: string | null): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith("image/")) {
    return true;
  }
  return IMAGE_FILE_EXT_RE.test(name);
}

export function classifyUploadKind(
  name: string,
  mimeType?: string | null,
): UploadBatchKind {
  return isAudioUploadFile(name, mimeType) ? "voice" : "media";
}

export function validateUploadFileSize(
  kind: UploadBatchKind,
  sizeBytes: number,
): string | null {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return "Plik jest pusty lub nieczytelny.";
  }
  if (kind === "voice" && sizeBytes > MAX_VOICE_FILE_SIZE_BYTES) {
    return `Plik przekracza limit ${MAX_VOICE_FILE_SIZE_MB} MB dla wiadomości głosowych.`;
  }
  if (kind === "media" && sizeBytes > MAX_FILE_SIZE_BYTES) {
    return `Plik przekracza limit ${MAX_FILE_SIZE_MB} MB.`;
  }
  return null;
}

/**
 * Pulls all files out of an HTML5 DataTransfer (used on Windows/browser where
 * HTML5 drag & drop is the active path). Linux Tauri uses native drop paths.
 */
export function extractDroppedFiles(
  dataTransfer: DataTransfer | null | undefined,
): File[] {
  if (!dataTransfer) {
    return [];
  }
  const files: File[] = [];
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      const file = dataTransfer.files[i];
      if (file) {
        files.push(file);
      }
    }
    return files;
  }
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (item && item.kind === "file" && typeof item.getAsFile === "function") {
        const file = item.getAsFile();
        if (file) {
          files.push(file);
        }
      }
    }
  }
  return files;
}
