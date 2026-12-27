import { afterEach, describe, expect, it } from "vitest";
import type { ChatMessage } from "@media-share/shared";
import {
  computeChatOverlayTtlMs,
  isVoiceFileSource,
  MAX_CHAT_OVERLAY_ITEMS,
  pushWalkieTalkieOverlayItem,
  resolveVoiceOverlayAudioAttrs,
  selectActiveOverlayAudioIds,
  WalkieTalkieOverlayStack,
} from "../src/components/ChatOverlayWindow";
import { isHologramVideoClip } from "../src/components/MediaOverlayWindow";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TalkingAvatar } from "../src/components/AvatarImage";
import { extractDroppedFiles } from "../src/utils/uploadBatch";
import { SOUND_EFFECT_ASSETS, SoundEffectsEngine } from "../src/services/soundEffects";
import { CLIENT_VERSION } from "../src/utils/mediaLimits";

function makeChatMessage(id: string, text: string, username = "ziomek"): ChatMessage {
  return {
    id,
    roomId: "11111111-1111-4111-8111-111111111111",
    sender: {
      id: "22222222-2222-4222-8222-222222222222",
      username,
    },
    text,
    createdAt: "2026-12-17T21:00:00.000Z",
  };
}

describe("extractDroppedFiles (Windows & cross-browser drag & drop)", () => {
  it("extracts files directly from dataTransfer.files when present", () => {
    const videoFile = new File([new Uint8Array([1, 2, 3, 4])], "clip.mp4", {
      type: "video/mp4",
    });
    const transfer = {
      files: [videoFile],
      items: [],
    } as unknown as DataTransfer;

    expect(extractDroppedFiles(transfer)).toEqual([videoFile]);
  });

  it("falls back to scanning dataTransfer.items for kind === 'file' when files is empty", () => {
    const imageFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "meme.png", {
      type: "image/png",
    });
    const transfer = {
      files: [],
      items: [
        { kind: "string", getAsFile: () => null },
        { kind: "file", getAsFile: () => null },
        { kind: "file", getAsFile: () => imageFile },
      ],
    } as unknown as DataTransfer;

    expect(extractDroppedFiles(transfer)).toEqual([imageFile]);
  });

  it("returns empty array cleanly for null dataTransfer or non-file drops", () => {
    expect(extractDroppedFiles(null)).toEqual([]);
    expect(
      extractDroppedFiles({
        files: [],
        items: [{ kind: "string", getAsFile: () => null }],
      } as unknown as DataTransfer),
    ).toEqual([]);
  });
});

describe("pushWalkieTalkieOverlayItem", () => {
  it("deduplicates messages by id and caps the overlay stack to maxItems and MAX_CHAT_OVERLAY_ITEMS", () => {
    const m1 = makeChatMessage("00000000-0000-4000-8000-000000000001", "pierwsza");
    const m2 = makeChatMessage("00000000-0000-4000-8000-000000000002", "druga");
    const m3 = makeChatMessage("00000000-0000-4000-8000-000000000003", "trzecia");
    const m4 = makeChatMessage("00000000-0000-4000-8000-000000000004", "czwarta");
    const m5 = makeChatMessage("00000000-0000-4000-8000-000000000005", "piąta");

    let items: ChatMessage[] = [];
    items = pushWalkieTalkieOverlayItem(items, m1, 4);
    items = pushWalkieTalkieOverlayItem(items, m2, 4);
    // Duplicate m1 should not create a second card
    items = pushWalkieTalkieOverlayItem(items, m1, 4);
    expect(items).toEqual([m1, m2]);

    items = pushWalkieTalkieOverlayItem(items, m3, 4);
    items = pushWalkieTalkieOverlayItem(items, m4, 4);
    items = pushWalkieTalkieOverlayItem(items, m5, 4);

    expect(items).toHaveLength(4);
    expect(items.map((m) => m.id)).toEqual([m2.id, m3.id, m4.id, m5.id]);

    let defaultItems: ChatMessage[] = [];
    for (let i = 1; i <= MAX_CHAT_OVERLAY_ITEMS + 2; i += 1) {
      const msg = makeChatMessage(
        `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        `msg-${i}`,
      );
      defaultItems = pushWalkieTalkieOverlayItem(defaultItems, msg);
    }
    expect(defaultItems).toHaveLength(MAX_CHAT_OVERLAY_ITEMS);
    expect(defaultItems[0]?.text).toBe("msg-3");
    expect(defaultItems[defaultItems.length - 1]?.text).toBe(
      `msg-${MAX_CHAT_OVERLAY_ITEMS + 2}`,
    );
  });
});

describe("computeChatOverlayTtlMs", () => {
  it("keeps short messages at the 7s minimum floor", () => {
    const shortMsg = makeChatMessage("00000000-0000-4000-8000-000000000010", "siema");
    expect(computeChatOverlayTtlMs(shortMsg)).toBe(7000);
  });

  it("scales display duration smoothly for longer and multiline messages", () => {
    const medium = makeChatMessage(
      "00000000-0000-4000-8000-000000000011",
      "Hej, widziałeś ten nowy patch? Podobno znerfili całą metę wczoraj wieczorem.",
    );
    const longSingleLine = makeChatMessage(
      "00000000-0000-4000-8000-000000000012",
      "a".repeat(220),
    );
    const longMultiline = makeChatMessage(
      "00000000-0000-4000-8000-000000000013",
      `${"a".repeat(70)}\n${"b".repeat(70)}\n${"c".repeat(80)}`,
    );

    const mediumTtl = computeChatOverlayTtlMs(medium);
    const longTtl = computeChatOverlayTtlMs(longSingleLine);
    const multilineTtl = computeChatOverlayTtlMs(longMultiline);

    expect(mediumTtl).toBeGreaterThan(7000);
    expect(longTtl).toBeGreaterThan(mediumTtl);
    expect(multilineTtl).toBeGreaterThan(longTtl);
  });

  it("caps very long text messages at 35s", () => {
    const huge = makeChatMessage(
      "00000000-0000-4000-8000-000000000014",
      "x".repeat(1200),
    );
    expect(computeChatOverlayTtlMs(huge)).toBe(35000);
  });

  it("preserves audio duration + exit buffer for voice messages", () => {
    const voiceMsg: ChatMessage = {
      ...makeChatMessage("00000000-0000-4000-8000-000000000015", ""),
      audio: {
        mediaUrl: "/media/voice.ogg",
        durationMs: 12000,
        source: "voice",
      },
    };
    expect(computeChatOverlayTtlMs(voiceMsg)).toBe(14000);
  });
});

describe("CLIENT_VERSION", () => {
  it("is a valid semver string synced from client package metadata", () => {
    expect(CLIENT_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });
});

describe("SoundEffectsEngine.playMessageIn", () => {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "window",
  );
  const originalAudioDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "Audio",
  );

  afterEach(() => {
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }

    if (originalAudioDescriptor) {
      Object.defineProperty(globalThis, "Audio", originalAudioDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "Audio");
    }
  });

  it("plays bundled message-in sound asset and suppresses playback when muted", () => {
    const played: Array<{ src: string; volume: number }> = [];

    class FakeAudio {
      src: string;
      volume = 1;
      constructor(src: string) {
        this.src = src;
      }
      play() {
        played.push({ src: this.src, volume: this.volume });
        return Promise.resolve();
      }
    }

    Object.defineProperty(globalThis, "window", {
      value: {},
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "Audio", {
      value: FakeAudio,
      configurable: true,
      writable: true,
    });

    const engine = new SoundEffectsEngine();
    engine.setSfxVolume(0.6);
    engine.playMessageIn();

    expect(played).toHaveLength(1);
    expect(played[0]?.src).toBe(SOUND_EFFECT_ASSETS.messageIn);
    expect(played[0]?.volume).toBeCloseTo(0.6, 5);

    // Muted should produce zero play calls
    engine.setSfxVolume(0);
    engine.playMessageIn();
    expect(played).toHaveLength(1);

    // Missing Audio should no-op without throwing
    Reflect.deleteProperty(globalThis, "Audio");
    const noAudioEngine = new SoundEffectsEngine();
    noAudioEngine.setSfxVolume(0.8);
    expect(() => noAudioEngine.playMessageIn()).not.toThrow();
  });
});

describe("Tactical Phosphor hologram gating", () => {
  it("activates optic overlay only for recorded webcam videos and live video streams", () => {
    expect(
      isHologramVideoClip({
        isLive: false,
        payload: { mediaType: "video", mediaSource: "recording" },
      }),
    ).toBe(true);
    expect(
      isHologramVideoClip({
        isLive: true,
        payload: { mediaType: "video", mediaSource: undefined },
      }),
    ).toBe(true);

    expect(
      isHologramVideoClip({
        isLive: false,
        payload: { mediaType: "video", mediaSource: "upload" },
      }),
    ).toBe(false);
    expect(
      isHologramVideoClip({
        isLive: false,
        payload: { mediaType: "video", mediaSource: "link" },
      }),
    ).toBe(false);
    expect(
      isHologramVideoClip({
        isLive: false,
        payload: { mediaType: "image", mediaSource: "recording" },
      }),
    ).toBe(false);
    expect(
      isHologramVideoClip({
        isLive: false,
        payload: { mediaType: "gif", mediaSource: "upload" },
      }),
    ).toBe(false);
    expect(
      isHologramVideoClip({
        isLive: true,
        payload: { mediaType: "audio", mediaSource: "upload" },
      }),
    ).toBe(false);
    expect(isHologramVideoClip(null)).toBe(false);
  });

  it("renders VOX·HOLO layers and energy variable on TalkingAvatar by default and respects hologram={false}", () => {
    const amberHtml = renderToStaticMarkup(
      createElement(TalkingAvatar, {
        alt: "tester",
        frame: { isOpen: true, energy: 0.65, translateY: 0, scale: 1, rotateDeg: 0 },
        tone: "amber",
      }),
    );
    expect(amberHtml).toContain("hud-vox-holo");
    expect(amberHtml).toContain('data-hologram="true"');
    expect(amberHtml).toContain('data-holo-tone="amber"');
    expect(amberHtml).toContain("--holo-energy:0.650");
    expect(amberHtml).not.toContain("is-live");

    const liveHtml = renderToStaticMarkup(
      createElement(TalkingAvatar, {
        alt: "tester",
        frame: { isOpen: false, energy: 0.2, translateY: 0, scale: 1, rotateDeg: 0 },
        tone: "live",
      }),
    );
    expect(liveHtml).toContain("hud-vox-holo");
    expect(liveHtml).toContain("is-live");
    expect(liveHtml).toContain('data-holo-tone="live"');

    const plainHtml = renderToStaticMarkup(
      createElement(TalkingAvatar, {
        alt: "tester",
        frame: { isOpen: false, energy: 0, translateY: 0, scale: 1, rotateDeg: 0 },
        hologram: false,
      }),
    );
    expect(plainHtml).toContain('data-hologram="false"');
    expect(plainHtml).not.toContain("hud-vox-holo-ghost");
    expect(plainHtml).not.toContain("hud-vox-holo-meter");
  });
});

describe("selectActiveOverlayAudioIds (independent file & voice lanes)", () => {
  const makeAudioMessage = (
    id: string,
    audio: NonNullable<ChatMessage["audio"]>,
  ): ChatMessage => ({
    ...makeChatMessage(id, ""),
    audio,
  });

  it("classifies file vs voice sources accurately including legacy live voice title", () => {
    expect(
      isVoiceFileSource({ mediaUrl: "/media/a.mp3", durationMs: 5000, source: "file" }),
    ).toBe(true);
    expect(
      isVoiceFileSource({ mediaUrl: "/media/v.ogg", durationMs: 5000, source: "voice" }),
    ).toBe(false);
    expect(
      isVoiceFileSource({ mediaUrl: "/media/v.ogg", durationMs: 5000, title: "Głosówka" }),
    ).toBe(false);
    expect(
      isVoiceFileSource({
        mediaUrl: "/media/v.ogg",
        durationMs: 5000,
        title: "Głosówka na żywo",
      }),
    ).toBe(false);
    expect(
      isVoiceFileSource({ mediaUrl: "/media/song.mp3", durationMs: 5000, title: "track.mp3" }),
    ).toBe(true);
  });

  it("lets a voice message play immediately while an audio file is active", () => {
    const fileMsg = makeAudioMessage("00000000-0000-4000-8000-000000000101", {
      mediaUrl: "/media/song.mp3",
      durationMs: 30000,
      source: "file",
      title: "song.mp3",
    });
    const voiceMsg = makeAudioMessage("00000000-0000-4000-8000-000000000102", {
      mediaUrl: "/media/voice.ogg",
      durationMs: 4000,
      source: "voice",
      title: "Głosówka",
    });
    const textMsg = makeChatMessage("00000000-0000-4000-8000-000000000103", "siema");

    expect(selectActiveOverlayAudioIds([fileMsg, textMsg, voiceMsg], [])).toEqual({
      activeVoxId: voiceMsg.id,
      activeFileId: fileMsg.id,
    });
  });

  it("still serializes packets within the same lane and skips completed entries", () => {
    const file1 = makeAudioMessage("00000000-0000-4000-8000-000000000201", {
      mediaUrl: "/media/1.mp3",
      durationMs: 20000,
      source: "file",
    });
    const file2 = makeAudioMessage("00000000-0000-4000-8000-000000000202", {
      mediaUrl: "/media/2.mp3",
      durationMs: 15000,
      source: "file",
    });
    const voice1 = makeAudioMessage("00000000-0000-4000-8000-000000000203", {
      mediaUrl: "/media/v1.ogg",
      durationMs: 3000,
      source: "voice",
    });
    const voice2 = makeAudioMessage("00000000-0000-4000-8000-000000000204", {
      mediaUrl: "/media/v2.ogg",
      durationMs: 4000,
      source: "voice",
    });

    expect(
      selectActiveOverlayAudioIds([file1, file2, voice1, voice2], []),
    ).toEqual({
      activeVoxId: voice1.id,
      activeFileId: file1.id,
    });

    expect(
      selectActiveOverlayAudioIds([file1, file2, voice1, voice2], [voice1.id]),
    ).toEqual({
      activeVoxId: voice2.id,
      activeFileId: file1.id,
    });

    expect(
      selectActiveOverlayAudioIds(
        [file1, file2, voice1, voice2],
        [file1.id, voice1.id, voice2.id],
      ),
    ).toEqual({
      activeVoxId: null,
      activeFileId: file2.id,
    });
  });
});

describe("voice overlay preload & raw fallback behavior", () => {
  it("defers <audio> src and preload for voice packets until raw fallback, and scopes file preload by queue state", () => {
    const url = "https://media.example.com/api/media/vox-1?token=tok";

    expect(
      resolveVoiceOverlayAudioAttrs({
        isFileSource: false,
        shouldPlay: true,
        useRawAudioFallback: false,
        resolvedUrl: url,
      }),
    ).toEqual({ src: undefined, preload: "none" });

    expect(
      resolveVoiceOverlayAudioAttrs({
        isFileSource: false,
        shouldPlay: true,
        useRawAudioFallback: true,
        resolvedUrl: url,
      }),
    ).toEqual({ src: url, preload: "none" });

    expect(
      resolveVoiceOverlayAudioAttrs({
        isFileSource: true,
        shouldPlay: true,
        useRawAudioFallback: false,
        resolvedUrl: url,
      }),
    ).toEqual({ src: url, preload: "auto" });

    expect(
      resolveVoiceOverlayAudioAttrs({
        isFileSource: true,
        shouldPlay: false,
        useRawAudioFallback: false,
        resolvedUrl: url,
      }),
    ).toEqual({ src: url, preload: "metadata" });

    const voiceMsg: ChatMessage = {
      ...makeChatMessage("00000000-0000-4000-8000-000000000301", ""),
      audio: {
        mediaUrl: "https://media.example.com/api/media/vox-1",
        durationMs: 4000,
        source: "voice",
        title: "Głosówka",
      },
    };
    const fileActive: ChatMessage = {
      ...makeChatMessage("00000000-0000-4000-8000-000000000302", ""),
      audio: {
        mediaUrl: "https://media.example.com/api/media/file-1",
        durationMs: 12000,
        source: "file",
        title: "song.mp3",
      },
    };
    const fileQueued: ChatMessage = {
      ...makeChatMessage("00000000-0000-4000-8000-000000000303", ""),
      audio: {
        mediaUrl: "https://media.example.com/api/media/file-2",
        durationMs: 10000,
        source: "file",
        title: "song2.mp3",
      },
    };

    const html = renderToStaticMarkup(
      createElement(WalkieTalkieOverlayStack, {
        messages: [voiceMsg, fileActive, fileQueued],
      }),
    );
    const audioTags = html.match(/<audio[^>]*>/g) ?? [];
    expect(audioTags).toHaveLength(3);
    expect(audioTags[0]).toContain('preload="none"');
    expect(audioTags[0]).not.toContain("src=");
    expect(audioTags[1]).toContain('preload="auto"');
    expect(audioTags[1]).toContain("file-1");
    expect(audioTags[2]).toContain('preload="metadata"');
    expect(audioTags[2]).toContain("file-2");
  });
});
