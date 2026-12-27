import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import {
  createSanitizedLoggerOptions,
  sanitizeUrlForLog,
} from "../../src/security/logRedaction.js";
import {
  DEFAULT_RATE_LIMIT_RULES,
  FixedWindowRateLimiter,
  registerRouteRateLimiting,
} from "../../src/security/rateLimit.js";

describe("Pino log redaction (URL query tokens & headers)", () => {
  it("redacts ?token= and sensitive query params while preserving non-sensitive params", () => {
    expect(
      sanitizeUrlForLog(
        "/api/media/550e8400-e29b-41d4-a716-446655440000?token=super_secret_hex_123456",
      ),
    ).toBe(
      "/api/media/550e8400-e29b-41d4-a716-446655440000?token=[REDACTED]",
    );

    expect(
      sanitizeUrlForLog("/ws?token=abc123&client=0.1.0&password=pw"),
    ).toBe("/ws?token=[REDACTED]&client=0.1.0&password=[REDACTED]");

    expect(sanitizeUrlForLog("/api/rooms/123/history?limit=25")).toBe(
      "/api/rooms/123/history?limit=25",
    );

    expect(sanitizeUrlForLog("/health")).toBe("/health");
  });

  it("produces sanitized Fastify logger options with req serializer and redact paths", () => {
    const opts = createSanitizedLoggerOptions("info") as {
      redact?: { paths?: string[]; censor?: string };
      serializers?: {
        req?: (req: unknown) => Record<string, unknown>;
      };
    };

    expect(opts.redact?.censor).toBe("[REDACTED]");
    expect(opts.redact?.paths).toContain("req.headers.authorization");
    expect(opts.redact?.paths).toContain("req.headers.cookie");

    const serialized = opts.serializers?.req?.({
      method: "GET",
      url: "/api/media/123?token=MY_SECRET_TOKEN_999",
      hostname: "localhost",
      ip: "127.0.0.1",
      headers: {
        authorization: "Bearer TOP_SECRET_BEARER",
      },
      socket: { remotePort: 54321 },
    });

    expect(serialized).toBeDefined();
    expect(JSON.stringify(serialized)).not.toContain("MY_SECRET_TOKEN_999");
    expect(JSON.stringify(serialized)).not.toContain("TOP_SECRET_BEARER");
    expect(serialized?.url).toBe("/api/media/123?token=[REDACTED]");
  });
});

describe("Route rate-limiting", () => {
  it("defines default rules for login, register, preview-link, upload, and enqueue", () => {
    const routes = DEFAULT_RATE_LIMIT_RULES.map(
      (r) => `${r.method} ${r.routeUrl}`,
    );
    expect(routes).toEqual(
      expect.arrayContaining([
        "POST /api/auth/register",
        "POST /api/auth/login",
        "POST /api/media/preview-link",
        "POST /api/media/upload",
        "POST /api/media/enqueue",
      ]),
    );
  });

  it("enforces fixed-window limits and resets after the window expires", () => {
    let nowMs = 1_000_000;
    const limiter = new FixedWindowRateLimiter({
      now: () => nowMs,
      pruneIntervalMs: 0,
    });

    expect(limiter.consume("login:1.2.3.4", 2, 10_000).allowed).toBe(true);
    expect(limiter.consume("login:1.2.3.4", 2, 10_000).allowed).toBe(true);

    const blocked = limiter.consume("login:1.2.3.4", 2, 10_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSec).toBe(10);

    // Different IP is unaffected
    expect(limiter.consume("login:5.6.7.8", 2, 10_000).allowed).toBe(true);

    // Advance past window
    nowMs += 10_001;
    expect(limiter.consume("login:1.2.3.4", 2, 10_000).allowed).toBe(true);

    limiter.close();
  });

  it("returns HTTP 429 with Retry-After and X-RateLimit headers when route limit is exceeded", async () => {
    const app = Fastify({ logger: false });
    registerRouteRateLimiting(app, [
      {
        id: "test_login",
        method: "POST",
        routeUrl: "/api/auth/login",
        maxRequests: 2,
        windowMs: 60_000,
      },
    ]);

    app.post("/api/auth/login", async () => ({ ok: true }));
    app.get("/health", async () => ({ ok: true }));

    const r1 = await app.inject({ method: "POST", url: "/api/auth/login" });
    const r2 = await app.inject({ method: "POST", url: "/api/auth/login" });
    const r3 = await app.inject({ method: "POST", url: "/api/auth/login" });
    const health = await app.inject({ method: "GET", url: "/health" });

    expect(r1.statusCode).toBe(200);
    expect(r1.headers["x-ratelimit-remaining"]).toBe("1");
    expect(r2.statusCode).toBe(200);
    expect(r2.headers["x-ratelimit-remaining"]).toBe("0");
    expect(r3.statusCode).toBe(429);
    expect(r3.headers["retry-after"]).toBeDefined();
    expect(r3.json()).toMatchObject({
      error: { code: "RATE_LIMITED" },
    });
    expect(health.statusCode).toBe(200);

    await app.close();
  });

  it("bounds FixedWindowRateLimiter buckets by pruning expired entries first and evicting oldest active entries", () => {
    let nowMs = 10_000;
    const limiter = new FixedWindowRateLimiter({
      now: () => nowMs,
      pruneIntervalMs: 0,
      maxBuckets: 2,
    });

    expect(limiter.consume("a", 2, 1_000).allowed).toBe(true);
    expect(limiter.consume("b", 2, 5_000).allowed).toBe(true);
    expect(limiter.size()).toBe(2);

    // Expire "a" only -> adding "c" prunes expired "a" and keeps "b" intact.
    nowMs = 11_500;
    expect(limiter.consume("c", 2, 5_000).allowed).toBe(true);
    expect(limiter.size()).toBe(2);
    expect(limiter.consume("b", 2, 5_000).remaining).toBe(0);

    // Both "b" and "c" active -> adding "d" evicts oldest active ("b").
    expect(limiter.consume("d", 2, 5_000).allowed).toBe(true);
    expect(limiter.size()).toBe(2);
    // "b" was evicted so a fresh consume starts back at remaining=1.
    expect(limiter.consume("b", 2, 5_000).remaining).toBe(1);

    limiter.close();
  });

  it("shares the GET rate-limit bucket with HEAD requests on /api/tts/announcement", async () => {
    const app = Fastify({ logger: false });
    registerRouteRateLimiting(app, [
      {
        id: "tts_announcement",
        method: "GET",
        routeUrl: "/api/tts/announcement",
        maxRequests: 2,
        windowMs: 60_000,
      },
    ]);

    app.route({
      method: ["GET", "HEAD"],
      url: "/api/tts/announcement",
      handler: async () => "ok",
    });

    const r1 = await app.inject({ method: "GET", url: "/api/tts/announcement" });
    const r2 = await app.inject({ method: "HEAD", url: "/api/tts/announcement" });
    const r3 = await app.inject({ method: "HEAD", url: "/api/tts/announcement" });

    expect(r1.statusCode).toBe(200);
    expect(r1.headers["x-ratelimit-remaining"]).toBe("1");
    expect(r2.statusCode).toBe(200);
    expect(r2.headers["x-ratelimit-remaining"]).toBe("0");
    expect(r3.statusCode).toBe(429);

    await app.close();
  });
});
