import {
  adminBroadcastUpdateRequestSchema,
  adminBroadcastUpdateResponseSchema,
  adminCleanupResponseSchema,
  adminStatsResponseSchema,
  apiErrorSchema,
  authResponseSchema,
  banUserRequestSchema,
  cancelQueueEntryResponseSchema,
  changeServerPasswordRequestSchema,
  changeServerPasswordResponseSchema,
  createRoomRequestSchema,
  createRoomResponseSchema,
  deleteRoomResponseSchema,
  enqueueImageMediaRequestSchema,
  enqueueJobResponseSchema,
  enqueueMediaResponseSchema,
  enqueueVideoLinkRequestSchema,
  enqueueVideoMediaRequestSchema,
  joinRoomRequestSchema,
  joinRoomResponseSchema,
  kickUserRequestSchema,
  linkPreviewRequestSchema,
  linkPreviewResponseSchema,
  listRoomBansResponseSchema,
  listRoomsResponseSchema,
  loginRequestSchema,
  logoutResponseSchema,
  meResponseSchema,
  moderationActionResponseSchema,
  radioCountriesResponseSchema,
  radioGeoStationsResponseSchema,
  radioRandomStationResponseSchema,
  radioStationHistoryResponseSchema,
  radioStationSearchResponseSchema,
  radioTagsResponseSchema,
  registerRequestSchema,
  roomHistoryResponseSchema,
  roomNudgeResponseSchema,
  skipClipRequestSchema,
  updateProfileRequestSchema,
  updateProfileResponseSchema,
  updateRoomSettingsRequestSchema,
  updateRoomSettingsResponseSchema,
  uploadMediaResponseSchema,
  uploadVoiceMessageResponseSchema,
  voteSkipRequestSchema,
  voteSkipResponseSchema,
} from "@media-share/shared";
import type {
  AdminBroadcastUpdateRequest,
  AdminBroadcastUpdateResponse,
  AdminCleanupResponse,
  AvatarPhase,
  UpdateProfileResponse,
  AdminStatsResponse,
  AuthResponse,
  BanUserRequest,
  CancelQueueEntryResponse,
  ChangeServerPasswordRequest,
  ChangeServerPasswordResponse,
  CreateRoomRequest,
  CreateRoomResponse,
  DeleteRoomResponse,
  EnqueueImageMediaRequest,
  EnqueueMediaResponse,
  EnqueueVideoLinkRequest,
  EnqueueVideoMediaRequest,
  JoinRoomRequest,
  JoinRoomResponse,
  KickUserRequest,
  LinkPreviewRequest,
  LinkPreviewResponse,
  ListRoomBansResponse,
  ListRoomsResponse,
  LoginRequest,
  LogoutResponse,
  MediaItemSummary,
  MediaJobStatus,
  MeResponse,
  ModerationActionResponse,
  QueueEntry,
  RadioCountriesResponse,
  RadioGeoStationsResponse,
  RadioRandomStationResponse,
  RadioStationHistoryResponse,
  RadioStationSearchQuery,
  RadioStationSearchResponse,
  RadioTagsResponse,
  RegisterRequest,
  RoomHistoryResponse,
  RoomNudgeResponse,
  SkipClipRequest,
  TtsAnnouncementKind,
  UpdateRoomSettingsRequest,
  UpdateRoomSettingsResponse,
  UploadMediaResponse,
  UploadVoiceMessageResponse,
  VoteSkipRequest,
  VoteSkipResponse,
} from "@media-share/shared";
import { normalizeServerBaseUrl } from "./storage";

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly retryAfterSec?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    retryAfterSec?: number,
  ) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSec = retryAfterSec;
  }
}

export function isServerUnavailableError(err: unknown): boolean {
  if (!(err instanceof ApiClientError)) {
    return false;
  }
  if (err.code === "NETWORK_ERROR" || err.status === 0) {
    return true;
  }
  return err.status === 502 || err.status === 503 || err.status === 504;
}

export interface ServerHealthResponse {
  status: "ok";
  serverTimeMs: number;
}

export type EnqueueLinkResult =
  | { kind: "job"; job: MediaJobStatus }
  | { kind: "enqueued"; mediaItem: MediaItemSummary; queueEntry: QueueEntry };

export interface UploadLocalMediaParams {
  file: File;
  roomId: string;
  source?: "upload" | "recording";
  title?: string;
  startSec?: number;
  endSec?: number;
  displaySec?: number;
}

export interface UploadVoiceMessageParams {
  file: File;
  roomId: string;
  source?: "voice" | "file";
  title?: string;
  text?: string;
  startSec?: number;
  endSec?: number;
  waveform?: number[];
}

interface ParseableSchema<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

function buildApiUrl(baseUrl: string, path: string): string {
  const normalized = normalizeServerBaseUrl(baseUrl);
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${normalized}${cleanPath}`;
}

function parseRetryAfterHeader(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : undefined;
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  const retryAfterSec = parseRetryAfterHeader(response);
  try {
    const raw: unknown = await response.json();
    const parsed = apiErrorSchema.safeParse(raw);
    if (parsed.success) {
      return new ApiClientError(
        response.status,
        parsed.data.error.code,
        parsed.data.error.message,
        parsed.data.error.details,
        retryAfterSec,
      );
    }
  } catch {
    // Response body is not JSON; fall back to HTTP status text.
  }

  return new ApiClientError(
    response.status,
    `HTTP_${response.status}`,
    response.statusText || `Błąd serwera (HTTP ${response.status})`,
    undefined,
    retryAfterSec,
  );
}

async function requestJson<T>(
  baseUrl: string,
  path: string,
  options: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    token?: string;
    body?: unknown;
    timeoutMs?: number;
    schema: ParseableSchema<T>;
  },
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const controller =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? new AbortController()
      : null;
  const timeoutId =
    controller !== null
      ? globalThis.setTimeout(() => controller.abort(), options.timeoutMs)
      : null;

  let response: Response;
  try {
    response = await fetch(buildApiUrl(baseUrl, path), {
      method: options.method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller?.signal,
    });
  } catch {
    throw new ApiClientError(
      0,
      "NETWORK_ERROR",
      "Nie udało się połączyć z serwerem. Sprawdź adres URL i połączenie sieciowe.",
    );
  } finally {
    if (timeoutId !== null) {
      globalThis.clearTimeout(timeoutId);
    }
  }

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  const raw: unknown = await response.json();
  const parsed = options.schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiClientError(
      response.status,
      "INVALID_RESPONSE",
      "Serwer zwrócił nieoczekiwany format odpowiedzi.",
    );
  }
  return parsed.data;
}

export const apiClient = {
  async checkHealth(
    baseUrl: string,
    timeoutMs = 4_000,
  ): Promise<ServerHealthResponse> {
    return requestJson<ServerHealthResponse>(baseUrl, "/health", {
      method: "GET",
      timeoutMs,
      schema: {
        safeParse(
          data: unknown,
        ): { success: true; data: ServerHealthResponse } | { success: false } {
          if (
            typeof data === "object" &&
            data !== null &&
            "status" in data &&
            (data as { status: unknown }).status === "ok" &&
            "serverTimeMs" in data &&
            typeof (data as { serverTimeMs: unknown }).serverTimeMs === "number"
          ) {
            return {
              success: true,
              data: {
                status: "ok",
                serverTimeMs: (data as { serverTimeMs: number }).serverTimeMs,
              },
            };
          }
          return { success: false };
        },
      },
    });
  },

  async register(baseUrl: string, body: RegisterRequest): Promise<AuthResponse> {
    const validated = registerRequestSchema.parse(body);
    return requestJson(baseUrl, "/api/auth/register", {
      method: "POST",
      body: validated,
      schema: authResponseSchema,
    });
  },

  async login(baseUrl: string, body: LoginRequest): Promise<AuthResponse> {
    const validated = loginRequestSchema.parse(body);
    return requestJson(baseUrl, "/api/auth/login", {
      method: "POST",
      body: validated,
      schema: authResponseSchema,
    });
  },

  async logout(baseUrl: string, token: string): Promise<LogoutResponse> {
    return requestJson(baseUrl, "/api/auth/logout", {
      method: "POST",
      token,
      body: {},
      schema: logoutResponseSchema,
    });
  },

  async getMe(baseUrl: string, token: string): Promise<MeResponse> {
    return requestJson(baseUrl, "/api/auth/me", {
      method: "GET",
      token,
      schema: meResponseSchema,
    });
  },

  async changeServerPassword(
    baseUrl: string,
    token: string,
    body: ChangeServerPasswordRequest,
  ): Promise<ChangeServerPasswordResponse> {
    const validated = changeServerPasswordRequestSchema.parse(body);
    return requestJson(baseUrl, "/api/admin/server-password", {
      method: "PUT",
      token,
      body: validated,
      schema: changeServerPasswordResponseSchema,
    });
  },

  async listRooms(baseUrl: string, token: string): Promise<ListRoomsResponse> {
    return requestJson(baseUrl, "/api/rooms", {
      method: "GET",
      token,
      schema: listRoomsResponseSchema,
    });
  },

  async createRoom(
    baseUrl: string,
    token: string,
    body: CreateRoomRequest,
  ): Promise<CreateRoomResponse> {
    const validated = createRoomRequestSchema.parse(body);
    return requestJson(baseUrl, "/api/rooms", {
      method: "POST",
      token,
      body: validated,
      schema: createRoomResponseSchema,
    });
  },

  async joinRoom(
    baseUrl: string,
    token: string,
    roomId: string,
    body: JoinRoomRequest = {},
  ): Promise<JoinRoomResponse> {
    const validated = joinRoomRequestSchema.parse(body);
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/join`,
      {
        method: "POST",
        token,
        body: validated,
        schema: joinRoomResponseSchema,
      },
    );
  },

  async updateRoomSettings(
    baseUrl: string,
    token: string,
    roomId: string,
    body: UpdateRoomSettingsRequest,
  ): Promise<UpdateRoomSettingsResponse> {
    const validated = updateRoomSettingsRequestSchema.parse(body);
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/settings`,
      {
        method: "PATCH",
        token,
        body: validated,
        schema: updateRoomSettingsResponseSchema,
      },
    );
  },

  async deleteRoom(
    baseUrl: string,
    token: string,
    roomId: string,
  ): Promise<DeleteRoomResponse> {
    return requestJson(baseUrl, `/api/rooms/${encodeURIComponent(roomId)}`, {
      method: "DELETE",
      token,
      schema: deleteRoomResponseSchema,
    });
  },

  async modSkip(
    baseUrl: string,
    token: string,
    roomId: string,
    body: SkipClipRequest = {},
  ): Promise<ModerationActionResponse> {
    const validated = skipClipRequestSchema.parse(body);
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/moderation/skip`,
      {
        method: "POST",
        token,
        body: validated,
        schema: moderationActionResponseSchema,
      },
    );
  },

  async modClearQueue(
    baseUrl: string,
    token: string,
    roomId: string,
  ): Promise<ModerationActionResponse> {
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/moderation/clear-queue`,
      {
        method: "POST",
        token,
        body: {},
        schema: moderationActionResponseSchema,
      },
    );
  },

  async modKick(
    baseUrl: string,
    token: string,
    roomId: string,
    body: KickUserRequest,
  ): Promise<ModerationActionResponse> {
    const validated = kickUserRequestSchema.parse(body);
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/moderation/kick`,
      {
        method: "POST",
        token,
        body: validated,
        schema: moderationActionResponseSchema,
      },
    );
  },

  async modBan(
    baseUrl: string,
    token: string,
    roomId: string,
    body: BanUserRequest,
  ): Promise<ModerationActionResponse> {
    const validated = banUserRequestSchema.parse(body);
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/moderation/ban`,
      {
        method: "POST",
        token,
        body: validated,
        schema: moderationActionResponseSchema,
      },
    );
  },

  async uploadMedia(
    baseUrl: string,
    token: string,
    params: UploadLocalMediaParams,
  ): Promise<UploadMediaResponse> {
    const formData = new FormData();
    // Append metadata fields before the binary file so streaming multipart
    // servers always receive them ahead of the file payload.
    formData.append("roomId", params.roomId);
    if (params.source) {
      formData.append("source", params.source);
    }
    if (params.title && params.title.trim().length > 0) {
      formData.append("title", params.title.trim());
    }
    if (params.startSec !== undefined && params.endSec !== undefined) {
      formData.append("startSec", String(params.startSec));
      formData.append("endSec", String(params.endSec));
    }
    if (params.displaySec !== undefined) {
      formData.append("displaySec", String(params.displaySec));
    }
    formData.append("file", params.file, params.file.name);

    let response: Response;
    try {
      response = await fetch(buildApiUrl(baseUrl, "/api/media/upload"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        body: formData,
      });
    } catch {
      throw new ApiClientError(
        0,
        "NETWORK_ERROR",
        "Błąd połączenia podczas wysyłania pliku.",
      );
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    const raw: unknown = await response.json();
    const parsed = uploadMediaResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiClientError(
        response.status,
        "INVALID_RESPONSE",
        "Nieprawidłowa odpowiedź serwera po wysłaniu pliku.",
      );
    }
    return parsed.data;
  },

  async uploadVoiceMessage(
    baseUrl: string,
    token: string,
    params: UploadVoiceMessageParams,
  ): Promise<UploadVoiceMessageResponse> {
    const formData = new FormData();
    formData.append("roomId", params.roomId);
    if (params.source) {
      formData.append("source", params.source);
    }
    if (params.title && params.title.trim().length > 0) {
      formData.append("title", params.title.trim());
    }
    if (params.text && params.text.trim().length > 0) {
      formData.append("text", params.text.trim());
    }
    if (params.startSec !== undefined && params.endSec !== undefined) {
      formData.append("startSec", String(params.startSec));
      formData.append("endSec", String(params.endSec));
    }
    if (params.waveform && params.waveform.length > 0) {
      formData.append("waveform", JSON.stringify(params.waveform));
    }
    formData.append("file", params.file, params.file.name);

    let response: Response;
    try {
      response = await fetch(buildApiUrl(baseUrl, "/api/chat/voice"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        body: formData,
      });
    } catch {
      throw new ApiClientError(
        0,
        "NETWORK_ERROR",
        "Błąd połączenia podczas wysyłania głosówki.",
      );
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    const raw: unknown = await response.json();
    const parsed = uploadVoiceMessageResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiClientError(
        response.status,
        "INVALID_RESPONSE",
        "Nieprawidłowa odpowiedź serwera po wysłaniu głosówki.",
      );
    }
    return parsed.data;
  },

  async previewLink(
    baseUrl: string,
    token: string,
    body: LinkPreviewRequest,
  ): Promise<LinkPreviewResponse> {
    const validated = linkPreviewRequestSchema.parse(body);
    return requestJson(baseUrl, "/api/media/preview-link", {
      method: "POST",
      token,
      body: validated,
      schema: linkPreviewResponseSchema,
    });
  },

  async enqueueLink(
    baseUrl: string,
    token: string,
    body: EnqueueVideoLinkRequest,
  ): Promise<EnqueueLinkResult> {
    const validated = enqueueVideoLinkRequestSchema.parse(body);
    let response: Response;
    try {
      response = await fetch(buildApiUrl(baseUrl, "/api/media/enqueue"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(validated),
      });
    } catch {
      throw new ApiClientError(
        0,
        "NETWORK_ERROR",
        "Nie udało się dodać linku do kolejki (błąd sieci).",
      );
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    const raw: unknown = await response.json();
    const jobParsed = enqueueJobResponseSchema.safeParse(raw);
    if (jobParsed.success) {
      return { kind: "job", job: jobParsed.data.job };
    }

    const directParsed = enqueueMediaResponseSchema.safeParse(raw);
    if (directParsed.success) {
      return {
        kind: "enqueued",
        mediaItem: directParsed.data.mediaItem,
        queueEntry: directParsed.data.queueEntry,
      };
    }

    throw new ApiClientError(
      response.status,
      "INVALID_RESPONSE",
      "Nieprawidłowa odpowiedź serwera przy dodawaniu linku.",
    );
  },

  async replayHistoryMedia(
    baseUrl: string,
    token: string,
    body: EnqueueVideoMediaRequest | EnqueueImageMediaRequest,
  ): Promise<EnqueueMediaResponse> {
    const validated =
      "displaySec" in body
        ? enqueueImageMediaRequestSchema.parse(body)
        : enqueueVideoMediaRequestSchema.parse(body);

    return requestJson(baseUrl, "/api/media/enqueue", {
      method: "POST",
      token,
      body: validated,
      schema: enqueueMediaResponseSchema,
    });
  },

  async getRoomHistory(
    baseUrl: string,
    token: string,
    roomId: string,
    limit: number = 25,
  ): Promise<RoomHistoryResponse> {
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/history?limit=${encodeURIComponent(String(limit))}`,
      {
        method: "GET",
        token,
        schema: roomHistoryResponseSchema,
      },
    );
  },

  async cancelQueueEntry(
    baseUrl: string,
    token: string,
    roomId: string,
    entryId: string,
  ): Promise<CancelQueueEntryResponse> {
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/queue/${encodeURIComponent(entryId)}`,
      {
        method: "DELETE",
        token,
        schema: cancelQueueEntryResponseSchema,
      },
    );
  },

  async voteSkip(
    baseUrl: string,
    token: string,
    roomId: string,
    body: VoteSkipRequest = {},
  ): Promise<VoteSkipResponse> {
    const validated = voteSkipRequestSchema.parse(body);
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/playback/vote-skip`,
      {
        method: "POST",
        token,
        body: validated,
        schema: voteSkipResponseSchema,
      },
    );
  },

  async nudgeRoom(
    baseUrl: string,
    token: string,
    roomId: string,
  ): Promise<RoomNudgeResponse> {
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/nudge`,
      {
        method: "POST",
        token,
        body: {},
        schema: roomNudgeResponseSchema,
      },
    );
  },

  async listRoomBans(
    baseUrl: string,
    token: string,
    roomId: string,
  ): Promise<ListRoomBansResponse> {
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/bans`,
      {
        method: "GET",
        token,
        schema: listRoomBansResponseSchema,
      },
    );
  },

  async unbanUser(
    baseUrl: string,
    token: string,
    roomId: string,
    userId: string,
  ): Promise<ModerationActionResponse> {
    return requestJson(
      baseUrl,
      `/api/rooms/${encodeURIComponent(roomId)}/bans/${encodeURIComponent(userId)}`,
      {
        method: "DELETE",
        token,
        schema: moderationActionResponseSchema,
      },
    );
  },

  async getAdminStats(
    baseUrl: string,
    token: string,
  ): Promise<AdminStatsResponse> {
    return requestJson(baseUrl, "/api/admin/stats", {
      method: "GET",
      token,
      schema: adminStatsResponseSchema,
    });
  },

  async runAdminCleanup(
    baseUrl: string,
    token: string,
  ): Promise<AdminCleanupResponse> {
    return requestJson(baseUrl, "/api/admin/cleanup", {
      method: "POST",
      token,
      body: {},
      schema: adminCleanupResponseSchema,
    });
  },

  async broadcastClientUpdate(
    baseUrl: string,
    token: string,
    payload: AdminBroadcastUpdateRequest,
  ): Promise<AdminBroadcastUpdateResponse> {
    const validated = adminBroadcastUpdateRequestSchema.parse(payload);
    return requestJson(baseUrl, "/api/admin/broadcast-update", {
      method: "POST",
      token,
      body: validated,
      schema: adminBroadcastUpdateResponseSchema,
    });
  },

  async updateAccountProfile(
    baseUrl: string,
    token: string,
    username: string,
  ): Promise<UpdateProfileResponse> {
    const validated = updateProfileRequestSchema.parse({ username });
    return requestJson(baseUrl, "/api/account/profile", {
      method: "PATCH",
      token,
      body: validated,
      schema: updateProfileResponseSchema,
    });
  },

  async uploadAccountAvatar(
    baseUrl: string,
    token: string,
    phase: AvatarPhase,
    file: Blob,
    fileName = `avatar-${phase}.webp`,
  ): Promise<UpdateProfileResponse> {
    const formData = new FormData();
    formData.append("file", file, fileName);

    const response = await fetch(
      buildApiUrl(baseUrl, `/api/account/avatar/${phase}`),
      {
        method: "PUT",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: formData,
      },
    );

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    const raw: unknown = await response.json();
    const parsed = updateProfileResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiClientError(
        response.status,
        "INVALID_RESPONSE",
        "Serwer zwrócił nieprawidłowe dane konta.",
      );
    }
    return parsed.data;
  },

  async deleteAccountAvatar(
    baseUrl: string,
    token: string,
    phase: AvatarPhase,
  ): Promise<UpdateProfileResponse> {
    return requestJson(baseUrl, `/api/account/avatar/${phase}`, {
      method: "DELETE",
      token,
      schema: updateProfileResponseSchema,
    });
  },

  async fetchTtsAnnouncement(
    baseUrl: string,
    token: string,
    kind: TtsAnnouncementKind,
    username?: string,
  ): Promise<ArrayBuffer> {
    const normalizedBase = normalizeServerBaseUrl(baseUrl);
    const params = new URLSearchParams({ kind });
    if (username) {
      params.set("username", username);
    }
    const response = await fetch(
      `${normalizedBase}/api/tts/announcement?${params.toString()}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    );
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return response.arrayBuffer();
  },

  async getRadioPresets(
    baseUrl: string,
    token: string,
  ): Promise<RadioStationSearchResponse> {
    return requestJson(baseUrl, "/api/radio/stations/presets", {
      method: "GET",
      token,
      schema: radioStationSearchResponseSchema,
    });
  },

  async searchRadioStations(
    baseUrl: string,
    token: string,
    query: Partial<RadioStationSearchQuery>,
  ): Promise<RadioStationSearchResponse> {
    const params = new URLSearchParams();
    if (query.q && query.q.trim().length > 0) {
      params.set("q", query.q.trim());
    }
    if (query.countryCode && query.countryCode.trim().length > 0) {
      params.set("countryCode", query.countryCode.trim().toUpperCase());
    }
    if (query.tag && query.tag.trim().length > 0) {
      params.set("tag", query.tag.trim());
    }
    if (query.order) {
      params.set("order", query.order);
    }
    if (query.offset !== undefined && query.offset > 0) {
      params.set("offset", String(query.offset));
    }
    if (query.hasGeo !== undefined) {
      params.set("hasGeo", query.hasGeo ? "true" : "false");
    }
    if (query.limit !== undefined) {
      params.set("limit", String(query.limit));
    }
    const qs = params.toString();
    return requestJson(
      baseUrl,
      `/api/radio/stations/search${qs ? `?${qs}` : ""}`,
      {
        method: "GET",
        token,
        schema: radioStationSearchResponseSchema,
      },
    );
  },

  async getRadioTags(
    baseUrl: string,
    token: string,
  ): Promise<RadioTagsResponse> {
    return requestJson(baseUrl, "/api/radio/tags", {
      method: "GET",
      token,
      schema: radioTagsResponseSchema,
    });
  },

  async getRadioCountries(
    baseUrl: string,
    token: string,
  ): Promise<RadioCountriesResponse> {
    return requestJson(baseUrl, "/api/radio/countries", {
      method: "GET",
      token,
      schema: radioCountriesResponseSchema,
    });
  },

  async getRandomRadioStation(
    baseUrl: string,
    token: string,
    query: { countryCode?: string; tag?: string } = {},
  ): Promise<RadioRandomStationResponse> {
    const params = new URLSearchParams();
    if (query.countryCode && query.countryCode.trim().length > 0) {
      params.set("countryCode", query.countryCode.trim().toUpperCase());
    }
    if (query.tag && query.tag.trim().length > 0) {
      params.set("tag", query.tag.trim());
    }
    const qs = params.toString();
    return requestJson(
      baseUrl,
      `/api/radio/stations/random${qs ? `?${qs}` : ""}`,
      {
        method: "GET",
        token,
        schema: radioRandomStationResponseSchema,
      },
    );
  },

  async getRadioGeoStations(
    baseUrl: string,
    token: string,
    query: { q?: string; countryCode?: string; tag?: string; limit?: number } = {},
  ): Promise<RadioGeoStationsResponse> {
    const params = new URLSearchParams();
    if (query.q && query.q.trim().length > 0) {
      params.set("q", query.q.trim());
    }
    if (query.countryCode && query.countryCode.trim().length > 0) {
      params.set("countryCode", query.countryCode.trim().toUpperCase());
    }
    if (query.tag && query.tag.trim().length > 0) {
      params.set("tag", query.tag.trim());
    }
    if (query.limit !== undefined) {
      params.set("limit", String(query.limit));
    }
    const qs = params.toString();
    return requestJson(
      baseUrl,
      `/api/radio/stations/geo${qs ? `?${qs}` : ""}`,
      {
        method: "GET",
        token,
        schema: radioGeoStationsResponseSchema,
      },
    );
  },

  async getRadioRoomHistory(
    baseUrl: string,
    token: string,
    roomId: string,
  ): Promise<RadioStationHistoryResponse> {
    return requestJson(
      baseUrl,
      `/api/radio/rooms/${encodeURIComponent(roomId)}/history`,
      {
        method: "GET",
        token,
        schema: radioStationHistoryResponseSchema,
      },
    );
  },
};
