CREATE TYPE "public"."room_kind" AS ENUM('standard', 'radio');--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "kind" "room_kind" DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "radio_station" jsonb;
