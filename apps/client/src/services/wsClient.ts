import {
  clientWsMessageSchema,
  serverWsMessageSchema,
} from "@media-share/shared";
import type { ClientWsMessage, ServerWsMessage } from "@media-share/shared";
import { CLIENT_VERSION } from "../utils/mediaLimits";
import {
  computeClockOffsetMs,
  updateRollingClockOffset,
} from "../utils/playbackSync";
import { computeNextRetryDelayMs } from "./serverWaiter";
import { isAndroidMobile, isDesktopTauri } from "./platform";
import { buildWebSocketUrl } from "./storage";

export type WsConnectionStatus =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "connected"
  | "reconnecting";

export interface WsReconnectState {
  attempt: number;
  checking: boolean;
  nextRetryAtMs: number | null;
}

export interface RealtimeWsCallbacks {
  onStatusChange: (status: WsConnectionStatus) => void;
  onMessage: (message: ServerWsMessage) => void;
  onClockSync: (clockOffsetMs: number, rttMs: number) => void;
  onReconnectStateChange?: (state: WsReconnectState | null) => void;
}

const SYNC_PING_INTERVAL_MS = 15_000;
export const SYNC_WATCHDOG_TIMEOUT_MS = 20_000;

export class RealtimeWsClient {
  private readonly serverBaseUrl: string;
  private readonly token: string;
  private readonly callbacks: RealtimeWsCallbacks;

  private ws: WebSocket | null = null;
  private closedManually = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private syncIntervalTimer: number | null = null;
  private pongWatchdogTimer: number | null = null;
  private lastServerMessageAtMs = 0;
  private serverMessageSeq = 0;
  private burstSyncTimers: number[] = [];
  private onlineListener: (() => void) | null = null;

  private clockSamples: number[] = [];
  private clockOffsetMs = 0;
  private lastRttMs = 0;

  constructor(
    serverBaseUrl: string,
    token: string,
    callbacks: RealtimeWsCallbacks,
  ) {
    this.serverBaseUrl = serverBaseUrl;
    this.token = token;
    this.callbacks = callbacks;
  }

  connect(): void {
    this.closedManually = false;
    this.reconnectAttempt = 0;
    this.attachOnlineListener();
    this.openSocket(false);
  }

  retryNow(): void {
    if (this.closedManually) {
      return;
    }
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.clearTimers();
    this.openSocket(true);
  }

  pingNow(): void {
    this.checkLiveness();
  }

  checkLiveness(): void {
    if (this.closedManually) {
      return;
    }
    if (
      !this.ws ||
      (this.ws.readyState !== WebSocket.OPEN &&
        this.ws.readyState !== WebSocket.CONNECTING)
    ) {
      this.retryNow();
      return;
    }
    if (this.ws.readyState === WebSocket.OPEN) {
      this.sendSyncPing();
    }
  }

  disconnect(): void {
    this.closedManually = true;
    this.detachOnlineListener();
    this.clearTimers();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (
        socket.readyState === WebSocket.OPEN ||
        socket.readyState === WebSocket.CONNECTING
      ) {
        socket.close(1000, "client_disconnect");
      }
    }
    this.callbacks.onReconnectStateChange?.(null);
    this.callbacks.onStatusChange("disconnected");
  }

  getClockOffsetMs(): number {
    return this.clockOffsetMs;
  }

  getLastRttMs(): number {
    return this.lastRttMs;
  }

  send(message: ClientWsMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const parsed = clientWsMessageSchema.safeParse(message);
    if (!parsed.success) {
      return false;
    }
    this.ws.send(JSON.stringify(parsed.data));
    return true;
  }

  private openSocket(isReconnect: boolean): void {
    this.clearTimers();
    if (isReconnect) {
      this.callbacks.onReconnectStateChange?.({
        attempt: Math.max(1, this.reconnectAttempt),
        checking: true,
        nextRetryAtMs: null,
      });
    }
    this.callbacks.onStatusChange(isReconnect ? "reconnecting" : "connecting");

    let wsUrl: string;
    try {
      wsUrl = buildWebSocketUrl(this.serverBaseUrl);
    } catch {
      this.callbacks.onStatusChange("disconnected");
      return;
    }

    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket || this.closedManually) {
        return;
      }
      this.callbacks.onStatusChange("authenticating");
      this.send({
        type: "auth",
        token: this.token,
        clientVersion: CLIENT_VERSION,
        deviceKind: isAndroidMobile()
          ? "mobile"
          : isDesktopTauri()
            ? "desktop"
            : "web",
      });
    };

    socket.onmessage = (event: MessageEvent<unknown>) => {
      if (this.ws !== socket || this.closedManually) {
        return;
      }
      if (typeof event.data !== "string") {
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = serverWsMessageSchema.safeParse(raw);
      if (!parsed.success) {
        return;
      }

      const msg = parsed.data;
      this.lastServerMessageAtMs = Date.now();
      this.serverMessageSeq += 1;
      this.clearPongWatchdog();
      if (msg.type === "auth:ok") {
        this.reconnectAttempt = 0;
        this.callbacks.onReconnectStateChange?.(null);
        // Seed rough initial clock offset before the first sync:pong completes.
        const roughOffset = Math.round(msg.serverTimeMs - Date.now());
        if (this.clockSamples.length === 0) {
          this.clockOffsetMs = roughOffset;
        }
        this.callbacks.onStatusChange("connected");
        this.startClockSyncLoop();
      } else if (msg.type === "sync:pong") {
        const nowMs = Date.now();
        const sample = computeClockOffsetMs(
          msg.clientTimeMs,
          msg.serverTimeMs,
          nowMs,
        );
        const rolling = updateRollingClockOffset(
          this.clockSamples,
          sample.offsetMs,
        );
        this.clockSamples = rolling.samples;
        this.clockOffsetMs = rolling.offsetMs;
        this.lastRttMs = sample.rttMs;
        this.callbacks.onClockSync(this.clockOffsetMs, this.lastRttMs);
      }

      this.callbacks.onMessage(msg);
    };

    socket.onerror = () => {
      // onclose handles reconnect scheduling cleanly.
    };

    socket.onclose = () => {
      if (this.ws !== socket) {
        return;
      }
      this.ws = null;
      this.clearSyncTimers();
      if (this.closedManually) {
        this.callbacks.onStatusChange("disconnected");
        return;
      }
      this.scheduleReconnect();
    };
  }

  private startClockSyncLoop(): void {
    this.clearSyncTimers();
    this.sendSyncPing();

    // Two quick burst pings converge the rolling median within ~1.5 seconds.
    const burst1 = window.setTimeout(() => this.sendSyncPing(), 500);
    const burst2 = window.setTimeout(() => this.sendSyncPing(), 1500);
    this.burstSyncTimers = [burst1, burst2];

    this.syncIntervalTimer = window.setInterval(() => {
      this.sendSyncPing();
    }, SYNC_PING_INTERVAL_MS);
  }

  private sendSyncPing(): void {
    const sent = this.send({
      type: "sync:ping",
      clientTimeMs: Date.now(),
    });
    if (sent) {
      this.armPongWatchdog();
    }
  }

  private armPongWatchdog(): void {
    if (this.pongWatchdogTimer !== null) {
      return;
    }
    const pingMessageSeq = this.serverMessageSeq;
    this.pongWatchdogTimer = globalThis.setTimeout(() => {
      this.pongWatchdogTimer = null;
      if (this.closedManually) {
        return;
      }
      if (this.serverMessageSeq > pingMessageSeq) {
        return;
      }
      this.forceReconnectZombieSocket();
    }, SYNC_WATCHDOG_TIMEOUT_MS) as unknown as number;
  }

  private clearPongWatchdog(): void {
    if (this.pongWatchdogTimer !== null) {
      globalThis.clearTimeout(this.pongWatchdogTimer);
      this.pongWatchdogTimer = null;
    }
  }

  private forceReconnectZombieSocket(): void {
    const stale = this.ws;
    this.ws = null;
    this.clearSyncTimers();
    if (stale) {
      stale.onopen = null;
      stale.onmessage = null;
      stale.onerror = null;
      stale.onclose = null;
      try {
        stale.close(4000, "pong_timeout");
      } catch {
        // Ignore close errors on zombie socket.
      }
    }
    if (!this.closedManually) {
      this.openSocket(true);
    }
  }

  private scheduleReconnect(): void {
    const delay = computeNextRetryDelayMs(this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.callbacks.onReconnectStateChange?.({
      attempt: this.reconnectAttempt,
      checking: false,
      nextRetryAtMs: Date.now() + delay,
    });
    this.callbacks.onStatusChange("reconnecting");
    this.reconnectTimer = window.setTimeout(() => {
      if (!this.closedManually) {
        this.openSocket(true);
      }
    }, delay);
  }

  private attachOnlineListener(): void {
    this.detachOnlineListener();
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
      return;
    }
    this.onlineListener = () => {
      if (!this.closedManually) {
        this.retryNow();
      }
    };
    window.addEventListener("online", this.onlineListener);
  }

  private detachOnlineListener(): void {
    if (
      this.onlineListener &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("online", this.onlineListener);
    }
    this.onlineListener = null;
  }

  private clearSyncTimers(): void {
    this.clearPongWatchdog();
    if (this.syncIntervalTimer !== null) {
      window.clearInterval(this.syncIntervalTimer);
      this.syncIntervalTimer = null;
    }
    for (const timer of this.burstSyncTimers) {
      window.clearTimeout(timer);
    }
    this.burstSyncTimers = [];
  }

  private clearTimers(): void {
    this.clearSyncTimers();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
