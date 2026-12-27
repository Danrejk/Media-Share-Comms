import { useCallback, useEffect, useRef, useState } from "react";
import {
  PLUTOMIERZ_WS_URL,
  loadPlutomierzCache,
  parsePlutomierzMessage,
  savePlutomierzCache,
} from "../utils/plutomierz";

export type PlutomierzStatus = "connecting" | "online" | "offline";

export interface PlutomierzState {
  value: number | null;
  activeUsers: number | null;
  status: PlutomierzStatus;
  lastUpdatedMs: number | null;
  reconnect: () => void;
}

const INITIAL_RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 30_000;
const CACHE_SAVE_INTERVAL_MS = 5_000;

export function usePlutomierz(): PlutomierzState {
  const cachedRef = useRef(loadPlutomierzCache());
  const lastCacheSaveMsRef = useRef(0);
  const [value, setValue] = useState<number | null>(cachedRef.current.value);
  const [activeUsers] = useState<number | null>(cachedRef.current.activeUsers);
  const [lastUpdatedMs, setLastUpdatedMs] = useState<number | null>(
    cachedRef.current.lastUpdatedMs,
  );
  const [status, setStatus] = useState<PlutomierzStatus>("connecting");

  const socketRef = useRef<WebSocket | null>(null);
  const timerRef = useRef<number | null>(null);
  const attemptRef = useRef(0);
  const disposedRef = useRef(false);
  const connectRef = useRef<() => void>(() => {});

  useEffect(() => {
    disposedRef.current = false;

    const isDocumentHidden = () =>
      typeof document !== "undefined" && Boolean(document.hidden);

    const closeSocket = () => {
      const prev = socketRef.current;
      socketRef.current = null;
      if (prev) {
        try {
          prev.onopen = null;
          prev.onmessage = null;
          prev.onerror = null;
          prev.onclose = null;
          prev.close();
        } catch {
          // Ignore close errors.
        }
      }
    };

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposedRef.current || isDocumentHidden()) {
        return;
      }
      clearTimer();
      const base = Math.min(
        MAX_RECONNECT_MS,
        INITIAL_RECONNECT_MS * 2 ** Math.min(attemptRef.current, 4),
      );
      const jitter = base * (0.85 + Math.random() * 0.3);
      attemptRef.current += 1;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        connectRef.current();
      }, Math.round(jitter));
    };

    const connect = () => {
      if (disposedRef.current) {
        return;
      }
      clearTimer();
      closeSocket();
      if (isDocumentHidden()) {
        return;
      }
      setStatus("connecting");

      let socket: WebSocket;
      try {
        socket = new WebSocket(PLUTOMIERZ_WS_URL);
      } catch {
        setStatus("offline");
        scheduleReconnect();
        return;
      }
      socketRef.current = socket;

      socket.onopen = () => {
        if (disposedRef.current || socketRef.current !== socket) {
          return;
        }
        attemptRef.current = 0;
      };

      socket.onmessage = (event) => {
        if (disposedRef.current || socketRef.current !== socket) {
          return;
        }
        const message = parsePlutomierzMessage(event.data);
        if (!message) {
          return;
        }
        if (message.kind === "pluta") {
          const nextUpdated = Date.now();
          const prevValue = cachedRef.current.value;
          const valueChanged = message.value !== prevValue;
          cachedRef.current = {
            value: message.value,
            activeUsers: cachedRef.current.activeUsers,
            lastUpdatedMs: nextUpdated,
          };
          if (valueChanged) {
            setValue(message.value);
            setLastUpdatedMs(nextUpdated);
          }
          setStatus((prev) => (prev === "online" ? prev : "online"));
          if (nextUpdated - lastCacheSaveMsRef.current >= CACHE_SAVE_INTERVAL_MS) {
            lastCacheSaveMsRef.current = nextUpdated;
            savePlutomierzCache(cachedRef.current);
          }
        } else {
          // Active users count is no longer displayed in PlutometerGauge;
          // avoid triggering React re-renders and synchronous localStorage writes.
          cachedRef.current = {
            ...cachedRef.current,
            activeUsers: message.count,
          };
        }
      };

      socket.onerror = () => {
        if (disposedRef.current || socketRef.current !== socket) {
          return;
        }
        setStatus("offline");
      };

      socket.onclose = () => {
        if (disposedRef.current || socketRef.current !== socket) {
          return;
        }
        socketRef.current = null;
        setStatus("offline");
        scheduleReconnect();
      };
    };

    const onVisibilityChange = () => {
      if (disposedRef.current) {
        return;
      }
      if (isDocumentHidden()) {
        clearTimer();
        closeSocket();
      } else if (!socketRef.current) {
        attemptRef.current = 0;
        connect();
      }
    };

    connectRef.current = connect;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (!isDocumentHidden()) {
      connect();
    }

    return () => {
      disposedRef.current = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      clearTimer();
      closeSocket();
    };
  }, []);

  const reconnect = useCallback(() => {
    attemptRef.current = 0;
    connectRef.current();
  }, []);

  return { value, activeUsers, status, lastUpdatedMs, reconnect };
}
