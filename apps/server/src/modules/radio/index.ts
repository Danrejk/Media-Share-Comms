import {
  RADIO_STATION_HISTORY_LIMIT,
  radioCountriesResponseSchema,
  radioGeoStationsQuerySchema,
  radioGeoStationsResponseSchema,
  radioRandomStationQuerySchema,
  radioRandomStationResponseSchema,
  radioStationHistoryResponseSchema,
  radioStationSearchQuerySchema,
  radioStationSearchResponseSchema,
  radioTagsResponseSchema,
  roomIdParamsSchema,
} from "@media-share/shared";
import { desc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { radioStationHistory, rooms } from "../../db/schema.js";
import type { ServerModuleContext } from "../../types.js";
import { RadioBrowserClient } from "./radioBrowserClient.js";
import { disposeAllHubs, proxyRadioStream } from "./streamProxy.js";

function sendApiError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(statusCode).send({ error: { code, message } });
}

export async function registerRadioModule(
  app: FastifyInstance,
  ctx: ServerModuleContext,
): Promise<void> {
  const client = new RadioBrowserClient();

  app.addHook("onClose", async () => {
    disposeAllHubs();
  });

  app.get("/api/radio/stations/presets", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const stations = await client.getPolishPresets();
    return reply
      .code(200)
      .send(radioStationSearchResponseSchema.parse({ stations }));
  });

  app.get("/api/radio/stations/search", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const parsed = radioStationSearchQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid search query",
      );
    }

    try {
      const stations = await client.searchStations(parsed.data);
      return reply
        .code(200)
        .send(radioStationSearchResponseSchema.parse({ stations }));
    } catch (err) {
      request.log.warn({ err }, "Radio Browser search failed");
      return sendApiError(
        reply,
        502,
        "RADIO_DIRECTORY_UNAVAILABLE",
        "Could not reach Radio Browser directory. Try again or use a custom stream URL.",
      );
    }
  });

  app.get("/api/radio/tags", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    try {
      const tags = await client.getTopTags(60);
      return reply.code(200).send(radioTagsResponseSchema.parse({ tags }));
    } catch (err) {
      request.log.warn({ err }, "Radio Browser tags fetch failed");
      return sendApiError(
        reply,
        502,
        "RADIO_DIRECTORY_UNAVAILABLE",
        "Could not reach Radio Browser directory.",
      );
    }
  });

  app.get("/api/radio/countries", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    try {
      const countries = await client.getCountries(120);
      return reply
        .code(200)
        .send(radioCountriesResponseSchema.parse({ countries }));
    } catch (err) {
      request.log.warn({ err }, "Radio Browser countries fetch failed");
      return sendApiError(
        reply,
        502,
        "RADIO_DIRECTORY_UNAVAILABLE",
        "Could not reach Radio Browser directory.",
      );
    }
  });

  app.get("/api/radio/stations/random", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const parsed = radioRandomStationQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid random station query",
      );
    }

    try {
      const station = await client.getRandomStation(parsed.data);
      return reply
        .code(200)
        .send(radioRandomStationResponseSchema.parse({ station }));
    } catch (err) {
      request.log.warn({ err }, "Radio Browser random station fetch failed");
      return sendApiError(
        reply,
        502,
        "RADIO_DIRECTORY_UNAVAILABLE",
        "Could not reach Radio Browser directory.",
      );
    }
  });

  app.get("/api/radio/stations/geo", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const parsed = radioGeoStationsQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid geo stations query",
      );
    }

    try {
      const stations = await client.getGeoStations(parsed.data);
      return reply
        .code(200)
        .send(radioGeoStationsResponseSchema.parse({ stations }));
    } catch (err) {
      request.log.warn({ err }, "Radio Browser geo stations fetch failed");
      return sendApiError(
        reply,
        502,
        "RADIO_DIRECTORY_UNAVAILABLE",
        "Could not reach Radio Browser directory.",
      );
    }
  });

  app.get("/api/radio/rooms/:roomId/stream", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const params = roomIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "VALIDATION_ERROR", "Invalid room ID");
    }

    const rows = await ctx.db
      .select({
        kind: rooms.kind,
        radioStation: rooms.radioStation,
      })
      .from(rooms)
      .where(eq(rooms.id, params.data.roomId))
      .limit(1);

    const room = rows[0];
    if (!room) {
      return sendApiError(reply, 404, "ROOM_NOT_FOUND", "Room not found");
    }

    if (room.kind !== "radio" || !room.radioStation?.streamUrl) {
      return sendApiError(
        reply,
        400,
        "NOT_A_RADIO_ROOM",
        "This room is not a radio channel",
      );
    }

    await proxyRadioStream(request, reply, room.radioStation.streamUrl);
  });

  app.get("/api/radio/rooms/:roomId/history", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const params = roomIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "VALIDATION_ERROR", "Invalid room ID");
    }

    const roomRows = await ctx.db
      .select({ id: rooms.id, kind: rooms.kind })
      .from(rooms)
      .where(eq(rooms.id, params.data.roomId))
      .limit(1);

    const room = roomRows[0];
    if (!room) {
      return sendApiError(reply, 404, "ROOM_NOT_FOUND", "Room not found");
    }
    if (room.kind !== "radio") {
      return sendApiError(
        reply,
        400,
        "NOT_A_RADIO_ROOM",
        "This room is not a radio channel",
      );
    }

    const rows = await ctx.db
      .select({
        id: radioStationHistory.id,
        roomId: radioStationHistory.roomId,
        station: radioStationHistory.station,
        playedByUsername: radioStationHistory.playedByUsername,
        playedAt: radioStationHistory.playedAt,
      })
      .from(radioStationHistory)
      .where(eq(radioStationHistory.roomId, params.data.roomId))
      .orderBy(desc(radioStationHistory.playedAt))
      .limit(RADIO_STATION_HISTORY_LIMIT);

    return reply.code(200).send(
      radioStationHistoryResponseSchema.parse({
        entries: rows.map((row) => ({
          id: row.id,
          roomId: row.roomId,
          station: row.station,
          playedByUsername: row.playedByUsername ?? null,
          playedAt: row.playedAt.toISOString(),
        })),
      }),
    );
  });

  app.get("/api/radio/preview", async (request, reply) => {
    const auth = await ctx.auth.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const query = request.query as { url?: unknown };
    const rawUrl = typeof query.url === "string" ? query.url.trim() : "";
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl) || rawUrl.length > 1024) {
      return sendApiError(reply, 400, "VALIDATION_ERROR", "Invalid stream URL");
    }

    await proxyRadioStream(request, reply, rawUrl);
  });
}

export {
  POLISH_RADIO_PRESETS,
  RadioBrowserClient,
  extractStreamUrlFromPlaylist,
  isPlaylistUrlOrContentType,
  mapRawStation,
} from "./radioBrowserClient.js";
export {
  RadioMetadataMonitor,
  extractIcyTitleFromBuffer,
  parseIcyStreamTitle,
  probeIcyNowPlaying,
  probeIcyNowPlayingDetailed,
  validateRadioStreamUrl,
} from "./icyMetadata.js";
export {
  clearStreamProxyCaches,
  disposeAllHubs,
  getActiveHubCount,
  normalizeStreamContentType,
  proxyRadioStream,
} from "./streamProxy.js";
