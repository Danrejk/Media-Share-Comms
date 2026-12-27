import { z } from "zod";
import { uuidSchema } from "./common.js";

export const roomKindSchema = z.enum(["standard", "radio"]);
export type RoomKind = z.infer<typeof roomKindSchema>;

const httpUrlSchema = z
  .string()
  .trim()
  .url("Must be a valid URL")
  .max(1024, "URL must be at most 1024 characters")
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "URL must use http:// or https:// protocol" },
  );

export const radioStationSchema = z.object({
  stationUuid: z.string().trim().min(1).max(128).nullable().optional(),
  name: z
    .string()
    .trim()
    .min(1, "Station name is required")
    .max(120, "Station name must be at most 120 characters"),
  streamUrl: httpUrlSchema,
  homepageUrl: httpUrlSchema.nullable().optional(),
  faviconUrl: httpUrlSchema.nullable().optional(),
  countryCode: z.string().trim().max(8).nullable().optional(),
  country: z.string().trim().max(80).nullable().optional(),
  tags: z.array(z.string().trim().max(40)).max(6).default([]),
  codec: z.string().trim().max(24).nullable().optional(),
  bitrate: z.number().int().min(0).max(2000).nullable().optional(),
  geoLat: z.number().min(-90).max(90).nullable().optional(),
  geoLong: z.number().min(-180).max(180).nullable().optional(),
  clickCount: z.number().int().nonnegative().nullable().optional(),
});
export type RadioStation = z.infer<typeof radioStationSchema>;

export const radioStationOrderSchema = z.enum([
  "clickcount",
  "clicktrend",
  "votes",
  "bitrate",
  "random",
]);
export type RadioStationOrder = z.infer<typeof radioStationOrderSchema>;

export const radioStationSearchQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  countryCode: z.string().trim().max(8).optional(),
  tag: z.string().trim().max(40).optional(),
  order: radioStationOrderSchema.default("clickcount"),
  offset: z.coerce.number().int().min(0).max(500).default(0),
  hasGeo: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
});
export type RadioStationSearchQuery = z.infer<
  typeof radioStationSearchQuerySchema
>;

export const radioStationSearchResponseSchema = z.object({
  stations: z.array(radioStationSchema),
});
export type RadioStationSearchResponse = z.infer<
  typeof radioStationSearchResponseSchema
>;

export const radioTagSummarySchema = z.object({
  name: z.string().trim().min(1).max(40),
  stationCount: z.number().int().nonnegative(),
});
export type RadioTagSummary = z.infer<typeof radioTagSummarySchema>;

export const radioTagsResponseSchema = z.object({
  tags: z.array(radioTagSummarySchema),
});
export type RadioTagsResponse = z.infer<typeof radioTagsResponseSchema>;

export const radioCountrySummarySchema = z.object({
  code: z.string().trim().min(2).max(8),
  name: z.string().trim().min(1).max(80),
  stationCount: z.number().int().nonnegative(),
});
export type RadioCountrySummary = z.infer<typeof radioCountrySummarySchema>;

export const radioCountriesResponseSchema = z.object({
  countries: z.array(radioCountrySummarySchema),
});
export type RadioCountriesResponse = z.infer<
  typeof radioCountriesResponseSchema
>;

export const radioRandomStationQuerySchema = z.object({
  countryCode: z.string().trim().max(8).optional(),
  tag: z.string().trim().max(40).optional(),
});
export type RadioRandomStationQuery = z.infer<
  typeof radioRandomStationQuerySchema
>;

export const radioRandomStationResponseSchema = z.object({
  station: radioStationSchema.nullable(),
});
export type RadioRandomStationResponse = z.infer<
  typeof radioRandomStationResponseSchema
>;

export const radioGeoStationsQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  countryCode: z.string().trim().max(8).optional(),
  tag: z.string().trim().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(4000).default(2500),
});
export type RadioGeoStationsQuery = z.infer<typeof radioGeoStationsQuerySchema>;

export const radioGeoStationsResponseSchema = z.object({
  stations: z.array(radioStationSchema),
});
export type RadioGeoStationsResponse = z.infer<
  typeof radioGeoStationsResponseSchema
>;

export const radioNowPlayingSchema = z.object({
  roomId: uuidSchema,
  stationName: z.string().trim().min(1).max(120),
  trackTitle: z.string().max(255).nullable(),
  updatedAtMs: z.number().int().nonnegative(),
});
export type RadioNowPlaying = z.infer<typeof radioNowPlayingSchema>;

export const radioStationHistoryEntrySchema = z.object({
  id: z.string().min(1),
  roomId: uuidSchema,
  station: radioStationSchema,
  playedByUsername: z.string().nullable(),
  playedAt: z.string(),
});
export type RadioStationHistoryEntry = z.infer<
  typeof radioStationHistoryEntrySchema
>;

export const radioStationHistoryResponseSchema = z.object({
  entries: z.array(radioStationHistoryEntrySchema),
});
export type RadioStationHistoryResponse = z.infer<
  typeof radioStationHistoryResponseSchema
>;
