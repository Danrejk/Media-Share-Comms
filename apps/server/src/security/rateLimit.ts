import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface RateLimitRule {
  id: string;
  method: "POST" | "PUT" | "PATCH" | "GET" | "HEAD" | "DELETE";
  /** Matches Fastify route pattern (`request.routeOptions.url`). */
  routeUrl: string;
  maxRequests: number;
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSec: number;
}

interface BucketEntry {
  count: number;
  resetAtMs: number;
}

export const DEFAULT_MAX_RATE_LIMIT_BUCKETS = 10_000;

export const DEFAULT_RATE_LIMIT_RULES: readonly RateLimitRule[] = [
  {
    id: "auth_register",
    method: "POST",
    routeUrl: "/api/auth/register",
    maxRequests: 10,
    windowMs: 15 * 60 * 1000,
  },
  {
    id: "auth_login",
    method: "POST",
    routeUrl: "/api/auth/login",
    maxRequests: 15,
    windowMs: 15 * 60 * 1000,
  },
  {
    id: "media_preview_link",
    method: "POST",
    routeUrl: "/api/media/preview-link",
    maxRequests: 20,
    windowMs: 60 * 1000,
  },
  {
    id: "media_upload",
    method: "POST",
    routeUrl: "/api/media/upload",
    maxRequests: 10,
    windowMs: 60 * 1000,
  },
  {
    id: "media_enqueue",
    method: "POST",
    routeUrl: "/api/media/enqueue",
    maxRequests: 10,
    windowMs: 60 * 1000,
  },
  {
    id: "admin_cleanup",
    method: "POST",
    routeUrl: "/api/admin/cleanup",
    maxRequests: 6,
    windowMs: 60 * 1000,
  },
  {
    id: "tts_announcement",
    method: "GET",
    routeUrl: "/api/tts/announcement",
    maxRequests: 60,
    windowMs: 60 * 1000,
  },
] as const;

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly now: () => number;
  private readonly maxBuckets: number;
  private pruneTimer: NodeJS.Timeout | null = null;

  constructor(options?: {
    now?: () => number;
    pruneIntervalMs?: number;
    maxBuckets?: number;
  }) {
    this.now = options?.now ?? (() => Date.now());
    this.maxBuckets = Math.max(
      1,
      Math.trunc(options?.maxBuckets ?? DEFAULT_MAX_RATE_LIMIT_BUCKETS),
    );
    const pruneIntervalMs = options?.pruneIntervalMs ?? 60_000;
    if (pruneIntervalMs > 0) {
      this.pruneTimer = setInterval(() => this.pruneExpired(), pruneIntervalMs);
      this.pruneTimer.unref();
    }
  }

  consume(
    key: string,
    maxRequests: number,
    windowMs: number,
  ): RateLimitDecision {
    const nowMs = this.now();
    const existing = this.buckets.get(key);

    if (!existing || existing.resetAtMs <= nowMs) {
      const resetAtMs = nowMs + windowMs;
      if (existing) {
        this.buckets.delete(key);
      } else if (this.buckets.size >= this.maxBuckets) {
        this.pruneExpired();
        while (this.buckets.size >= this.maxBuckets) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey === undefined) {
            break;
          }
          this.buckets.delete(oldestKey);
        }
      }
      this.buckets.set(key, { count: 1, resetAtMs });
      return {
        allowed: true,
        limit: maxRequests,
        remaining: Math.max(0, maxRequests - 1),
        resetAtMs,
        retryAfterSec: 0,
      };
    }

    if (existing.count >= maxRequests) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((existing.resetAtMs - nowMs) / 1000),
      );
      return {
        allowed: false,
        limit: maxRequests,
        remaining: 0,
        resetAtMs: existing.resetAtMs,
        retryAfterSec,
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      limit: maxRequests,
      remaining: Math.max(0, maxRequests - existing.count),
      resetAtMs: existing.resetAtMs,
      retryAfterSec: 0,
    };
  }

  pruneExpired(): number {
    const nowMs = this.now();
    let removed = 0;
    for (const [key, entry] of this.buckets.entries()) {
      if (entry.resetAtMs <= nowMs) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.buckets.size;
  }

  close(): void {
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.buckets.clear();
  }
}

export function registerRouteRateLimiting(
  app: FastifyInstance,
  rules: readonly RateLimitRule[] = DEFAULT_RATE_LIMIT_RULES,
  options?: { now?: () => number; maxBuckets?: number },
): FixedWindowRateLimiter {
  const limiter = new FixedWindowRateLimiter({
    now: options?.now,
    maxBuckets: options?.maxBuckets,
  });
  const ruleMap = new Map<string, RateLimitRule>();

  for (const rule of rules) {
    ruleMap.set(`${rule.method}:${rule.routeUrl}`, rule);
  }

  app.addHook(
    "onRequest",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const routeUrl = request.routeOptions.url;
      if (!routeUrl) {
        return;
      }
      const method = request.method.toUpperCase();
      const rule =
        ruleMap.get(`${method}:${routeUrl}`) ??
        (method === "HEAD" ? ruleMap.get(`GET:${routeUrl}`) : undefined);
      if (!rule) {
        return;
      }

      const clientKey = `${rule.id}:${request.ip || "unknown"}`;
      const decision = limiter.consume(
        clientKey,
        rule.maxRequests,
        rule.windowMs,
      );

      reply.header("X-RateLimit-Limit", String(decision.limit));
      reply.header("X-RateLimit-Remaining", String(decision.remaining));
      reply.header(
        "X-RateLimit-Reset",
        String(Math.ceil(decision.resetAtMs / 1000)),
      );

      if (!decision.allowed) {
        reply.header("Retry-After", String(decision.retryAfterSec));
        return reply.code(429).send({
          error: {
            code: "RATE_LIMITED",
            message: "Too many requests. Please try again later.",
          },
        });
      }
    },
  );

  app.addHook("onClose", async () => {
    limiter.close();
  });

  return limiter;
}
