import { describe, expect, it } from "vitest";
import {
  RADIO_MAP_ROOM_SLUG,
  ROOM_INVITE_COOLDOWN_MS,
  ROOM_INVITE_TTL_MS,
} from "@media-share/shared";
import type { RoomSummary, UserPublic, WsServerRoomInvite } from "@media-share/shared";
import {
  buildChannelDetailRows,
  getChannelContextPermissions,
} from "../src/components/transceiver/ChannelContextMenu";
import { nativeBridge } from "../src/services/nativeBridge";

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const ADMIN_ID = "33333333-3333-4333-8333-333333333333";

const standardRoom: RoomSummary = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  slug: "memy",
  name: "Memy",
  isDefault: false,
  hasPassword: true,
  ownerId: OWNER_ID,
  maxClipSec: 45,
  maxVoiceSec: 25,
  fifoQueue: true,
  kind: "standard",
  radioStation: null,
  memberCount: 4,
  createdAt: "2026-01-01T12:00:00.000Z",
};

const defaultRoom: RoomSummary = {
  ...standardRoom,
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  slug: "glowny",
  name: "Główny",
  isDefault: true,
  hasPassword: false,
  ownerId: null,
  fifoQueue: false,
};

const radioRoom: RoomSummary = {
  id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  slug: "rmf-fm",
  name: "RMF FM",
  isDefault: false,
  hasPassword: false,
  ownerId: OWNER_ID,
  maxClipSec: 60,
  maxVoiceSec: 60,
  fifoQueue: false,
  kind: "radio",
  radioStation: {
    stationUuid: "st-1",
    name: "RMF FM",
    streamUrl: "https://example.com/rmf.mp3",
    countryCode: "PL",
    bitrate: 128,
  },
  memberCount: 7,
  createdAt: "2026-01-01T12:00:00.000Z",
};

const radioMapRoom: RoomSummary = {
  ...radioRoom,
  id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  slug: RADIO_MAP_ROOM_SLUG,
  name: "RADIO MAPA",
};

const regularUser: Pick<UserPublic, "id" | "role"> = {
  id: OTHER_USER_ID,
  role: "user",
};

const ownerUser: Pick<UserPublic, "id" | "role"> = {
  id: OWNER_ID,
  role: "user",
};

const adminUser: Pick<UserPublic, "id" | "role"> = {
  id: ADMIN_ID,
  role: "admin",
};

describe("ChannelContextMenu permissions & details", () => {
  it("hides edit and delete for non-owner regular users while allowing invite", () => {
    const perms = getChannelContextPermissions(standardRoom, regularUser, defaultRoom);
    expect(perms.canEdit).toBe(false);
    expect(perms.canDelete).toBe(false);
    expect(perms.canInvite).toBe(true);
    expect(perms.inviteDisabledReason).toBeNull();
  });

  it("allows edit and delete for room owner on non-default standard room", () => {
    const perms = getChannelContextPermissions(standardRoom, ownerUser, defaultRoom);
    expect(perms.canEdit).toBe(true);
    expect(perms.canDelete).toBe(true);
    expect(perms.canInvite).toBe(true);
  });

  it("allows edit but blocks delete for admin on default and RADIO MAPA rooms", () => {
    const defaultPerms = getChannelContextPermissions(defaultRoom, adminUser, standardRoom);
    expect(defaultPerms.canEdit).toBe(true);
    expect(defaultPerms.canDelete).toBe(false);

    const radioMapPerms = getChannelContextPermissions(radioMapRoom, adminUser, defaultRoom);
    expect(radioMapPerms.canEdit).toBe(true);
    expect(radioMapPerms.canDelete).toBe(false);
  });

  it("disables invite when right-clicking the active room or when no room is active", () => {
    const sameRoom = getChannelContextPermissions(standardRoom, regularUser, standardRoom);
    expect(sameRoom.canInvite).toBe(false);
    expect(sameRoom.inviteDisabledReason).toBeTruthy();

    const noActive = getChannelContextPermissions(standardRoom, regularUser, null);
    expect(noActive.canInvite).toBe(false);
    expect(noActive.inviteDisabledReason).toBeTruthy();
  });

  it("builds full detail rows for standard channel settings", () => {
    const rows = buildChannelDetailRows(standardRoom, null);
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ["online", "4 os."],
      ["access", "Hasło"],
      ["clip", "45s"],
      ["voice", "25s"],
      ["fifo", "Włączona"],
    ]);
  });

  it("builds radio channel details including station and currently playing track", () => {
    const rows = buildChannelDetailRows(radioRoom, "Daft Punk - Digital Love");
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ["online", "7 os."],
      ["access", "Otwarty"],
      ["station", "RMF FM (PL · 128 kbps)"],
      ["track", "Daft Punk - Digital Love"],
    ]);
  });
});

describe("Channel invite constants & nativeBridge browser fallbacks", () => {
  it("uses 60s TTL and positive anti-spam cooldown", () => {
    expect(ROOM_INVITE_TTL_MS).toBe(60_000);
    expect(ROOM_INVITE_COOLDOWN_MS).toBeGreaterThan(0);
  });

  it("resolves channel invite overlay helpers safely outside Tauri runtime", async () => {
    const sampleInvite: WsServerRoomInvite = {
      type: "room:invite",
      inviteId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      fromRoomId: defaultRoom.id,
      fromRoomName: defaultRoom.name,
      from: { id: OWNER_ID, username: "Dan" },
      targetRoom: radioRoom,
      radioNowPlaying: "Justice - Genesis",
      ttlMs: ROOM_INVITE_TTL_MS,
      serverTimeMs: Date.now(),
    };

    await expect(
      nativeBridge.pushChannelInviteOverlay(sampleInvite),
    ).resolves.toBeUndefined();
    await expect(nativeBridge.getChannelInviteOverlayItems()).resolves.toEqual([]);
    await expect(
      nativeBridge.respondChannelInviteOverlay(sampleInvite, "join"),
    ).resolves.toBeUndefined();
    await expect(nativeBridge.hideChannelInviteOverlay()).resolves.toBeUndefined();

    const unsubPush = nativeBridge.onChannelInviteOverlayPush(() => {});
    const unsubClear = nativeBridge.onChannelInviteOverlayClear(() => {});
    const unsubAction = nativeBridge.onChannelInviteOverlayAction(() => {});
    unsubPush();
    unsubClear();
    unsubAction();
  });
});
