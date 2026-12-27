import { createHash, randomBytes } from "node:crypto";
import argon2 from "argon2";
import type { FastifyRequest } from "fastify";

export const SESSION_TOKEN_BYTES = 32;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, {
    type: argon2.argon2id,
  });
}

export async function verifyPassword(
  hash: string,
  plain: string,
): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain);
  } catch {
    return false;
  }
}

export function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString("hex");
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function computeSessionExpiry(ttlDays: number, nowMs = Date.now()): Date {
  return new Date(nowMs + ttlDays * MS_PER_DAY);
}

/**
 * Extracts a bearer token from `Authorization: Bearer <token>`, or for `GET`
 * requests falls back to `?token=<token>` (required for HTML5 `<video>`/`<img>`
 * Range streaming requests that cannot attach custom Authorization headers).
 */
export function extractAuthToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1];
    }
  }

  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") {
    const query = request.query;
    if (typeof query === "object" && query !== null && "token" in query) {
      const rawToken = (query as { token?: unknown }).token;
      if (typeof rawToken === "string" && rawToken.trim().length > 0) {
        return rawToken.trim();
      }
    }

    if (typeof request.url === "string" && request.url.includes("?")) {
      try {
        const parsed = new URL(request.url, "http://localhost");
        const tokenParam = parsed.searchParams.get("token");
        if (tokenParam && tokenParam.trim().length > 0) {
          return tokenParam.trim();
        }
      } catch {
        return null;
      }
    }
  }

  return null;
}

export function isUniqueViolationError(err: unknown): boolean {
  return getDatabaseErrorCode(err) === "23505";
}

function getDatabaseErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  if ("code" in err && typeof err.code === "string") {
    return err.code;
  }
  if ("cause" in err) {
    return getDatabaseErrorCode(err.cause);
  }
  return undefined;
}
