import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyUploadKind,
  extractDroppedFiles,
  fileNameFromPath,
  isAudioUploadFile,
  isImageUploadFile,
  stripFileExtension,
  validateUploadFileSize,
  type UploadBatchItem,
} from "../src/utils/uploadBatch";
import { MAX_FILE_SIZE_BYTES, MAX_VOICE_FILE_SIZE_BYTES, type RoomSummary } from "@media-share/shared";

const hookState: {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateCursor: number;
  refCursor: number;
  effects: Array<{ fn: () => void | (() => void); deps: unknown[] | undefined }>;
  effectDeps: Array<unknown[] | undefined>;
  effectCleanups: Array<(() => void) | undefined>;
  effectCursor: number;
} = {
  states: [],
  refs: [],
  stateCursor: 0,
  refCursor: 0,
  effects: [],
  effectDeps: [],
  effectCleanups: [],
  effectCursor: 0,
};

function resetHookState() {
  hookState.states = [];
  hookState.refs = [];
  hookState.stateCursor = 0;
  hookState.refCursor = 0;
  hookState.effects = [];
  hookState.effectDeps = [];
  hookState.effectCleanups = [];
  hookState.effectCursor = 0;
}

vi.mock("react", () => ({
  useState: <T,>(initial: T | (() => T)) => {
    const idx = hookState.stateCursor++;
    if (!(idx in hookState.states)) {
      hookState.states[idx] =
        typeof initial === "function" ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      hookState.states[idx] =
        typeof next === "function"
          ? (next as (prev: T) => T)(hookState.states[idx] as T)
          : next;
    };
    return [hookState.states[idx] as T, setState] as const;
  },
  useRef: <T,>(initial: T) => {
    const idx = hookState.refCursor++;
    if (!(idx in hookState.refs)) {
      hookState.refs[idx] = { current: initial };
    }
    return hookState.refs[idx] as { current: T };
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookState.effectCursor++;
    const prevDeps = hookState.effectDeps[idx];
    const changed =
      !deps ||
      !prevDeps ||
      deps.length !== prevDeps.length ||
      deps.some((d, i) => !Object.is(d, prevDeps[i]));
    if (changed) {
      hookState.effectDeps[idx] = deps;
      hookState.effects.push({ fn, deps });
    }
  },
}));

const { uploadMediaMock } = vi.hoisted(() => ({
  uploadMediaMock: vi.fn(async () => ({})),
}));
vi.mock("../src/services/apiClient", () => ({
  ApiClientError: class ApiClientError extends Error {},
  apiClient: {
    uploadMedia: uploadMediaMock,
    uploadVoiceMessage: vi.fn(async () => ({})),
  },
}));

import { useUploadBatch } from "../src/hooks/useUploadBatch";

describe("upload batch utilities", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    uploadMediaMock.mockClear();
  });

  it("extracts a display filename from POSIX and Windows paths", () => {
    expect(fileNameFromPath("/home/user/Videos/clip.mp4")).toBe("clip.mp4");
    expect(fileNameFromPath("C:\\Users\\me\\song.mp3")).toBe("song.mp3");
    expect(fileNameFromPath("/tmp/dir/")).toBe("dir");
    expect(fileNameFromPath("")).toBe("plik");
  });

  it("strips extensions only when a filename stem exists", () => {
    expect(stripFileExtension("holiday.video.mp4")).toBe("holiday.video");
    expect(stripFileExtension("clip")).toBe("clip");
    expect(stripFileExtension(".hidden")).toBe(".hidden");
  });

  it("classifies audio (including voice extensions) separately from media", () => {
    expect(classifyUploadKind("voice.mp3")).toBe("voice");
    expect(classifyUploadKind("recording.wav", "application/octet-stream")).toBe("voice");
    expect(classifyUploadKind("sound.bin", "audio/ogg")).toBe("voice");
    expect(classifyUploadKind("movie.mp4")).toBe("media");
    expect(classifyUploadKind("photo.jpeg")).toBe("media");
    expect(isAudioUploadFile("clip.m4a")).toBe(true);
    expect(isImageUploadFile("snap.webp")).toBe(true);
  });

  it("validates size limits per upload kind", () => {
    expect(validateUploadFileSize("media", 0)).toMatch(/pusty/i);
    expect(validateUploadFileSize("media", MAX_FILE_SIZE_BYTES)).toBeNull();
    expect(validateUploadFileSize("media", MAX_FILE_SIZE_BYTES + 1)).toMatch(/limit/i);
    expect(validateUploadFileSize("voice", MAX_VOICE_FILE_SIZE_BYTES)).toBeNull();
    expect(validateUploadFileSize("voice", MAX_VOICE_FILE_SIZE_BYTES + 1)).toMatch(
      /głosowych/i,
    );
  });

  it("extracts every dropped file from files and falls back to items", () => {
    const fileA = new File(["a"], "a.mp4", { type: "video/mp4" });
    const fileB = new File(["b"], "b.png", { type: "image/png" });
    const files = extractDroppedFiles({
      files: [fileA, fileB],
    } as unknown as DataTransfer);
    expect(files.map((file) => file.name)).toEqual(["a.mp4", "b.png"]);

    const fromItems = extractDroppedFiles({
      files: [],
      items: [
        { kind: "string" },
        { kind: "file", getAsFile: () => fileB },
      ],
    } as unknown as DataTransfer);
    expect(fromItems.map((file) => file.name)).toEqual(["b.png"]);
    expect(extractDroppedFiles(null)).toEqual([]);
  });

  it("supports batch item status shape", () => {
    const item: UploadBatchItem = {
      id: "batch-1",
      roomId: "room-1",
      name: "clip.mp4",
      title: "clip",
      kind: "media",
      status: "pending",
    };
    expect(item.kind).toBe("media");
  });

  it("clears completed File reference while preserving size and metadata on done", async () => {
    resetHookState();
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });

    const render = () => {
      hookState.stateCursor = 0;
      hookState.refCursor = 0;
      hookState.effectCursor = 0;
      hookState.effects = [];
      const result = useUploadBatch({
        serverBaseUrl: "http://localhost:3000",
        token: "token-123",
      });
      for (const eff of hookState.effects) {
        const cleanup = eff.fn();
        if (typeof cleanup === "function") {
          hookState.effectCleanups.push(cleanup);
        }
      }
      return result;
    };

    const room = {
      id: "room-1",
      name: "General",
      maxClipSec: 30,
      maxVoiceSec: 60,
    } as RoomSummary;
    const file = new File([new Uint8Array([1, 2, 3, 4, 5])], "clip.mp4", {
      type: "video/mp4",
    });

    let hook = render();
    hook.enqueueFiles([file], room);
    render(); // runs effect that transitions pending -> uploading
    hook = render();
    expect(hook.items[0]?.status).toBe("uploading");
    expect(hook.items[0]?.file).toBe(file);

    await vi.waitFor(() => {
      expect(uploadMediaMock).toHaveBeenCalledTimes(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    hook = render();
    expect(hook.items).toHaveLength(1);
    expect(hook.items[0]).toMatchObject({
      name: "clip.mp4",
      title: "clip",
      kind: "media",
      size: 5,
      status: "done",
      file: undefined,
    });
    expect("file" in hook.items[0]!).toBe(true);
    expect(hook.items[0]?.file).toBeUndefined();

    hook.clearAll();
    for (const cleanup of hookState.effectCleanups) {
      cleanup?.();
    }
  });
});
