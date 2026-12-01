import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  RelayToDaemonMessageSchema,
  type DaemonToRelayMessage,
  type RelayToDaemonMessage,
} from "@cyber-chat/protocol";
import { signAuthChallenge, type LocalIdentity } from "@cyber-chat/core";

export type RelayConnectionState = "disconnected" | "connecting" | "connected" | "error";

export interface RelayClientHooks {
  onStateChange: (
    state: RelayConnectionState,
    error?: string,
    reconnectAttempt?: number,
  ) => void;
  onLatency?: (rttMs: number | null) => void;
  onMessage: (msg: RelayToDaemonMessage) => void;
  onAuthenticated: () => void;
}

export interface RelayClientOptions {
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

export function httpToWsRelayUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  const cleanPath = url.pathname.replace(/\/+$/, "");
  url.pathname = cleanPath.endsWith("/ws") ? cleanPath : `${cleanPath}/ws`;
  return url.toString();
}

export function wsToHttpRelayUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  if (url.pathname.endsWith("/ws")) {
    url.pathname = url.pathname.slice(0, -3) || "/";
  }
  return url.toString().replace(/\/$/, "");
}

export class RelayClient {
  private ws: WebSocket | null = null;
  private state: RelayConnectionState = "disconnected";
  private manualClose = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatTimeoutTimer: NodeJS.Timeout | null = null;
  private lastActivityAt = 0;
  private reconnectAttempts = 0;
  private currentWsUrl: string | null = null;
  private displayName = "Developer";
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;

  constructor(
    private readonly identity: LocalIdentity,
    private readonly hooks: RelayClientHooks,
    options?: RelayClientOptions,
  ) {
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 25_000;
    this.heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? 10_000;
  }

  get connectionState(): RelayConnectionState {
    return this.state;
  }

  connect(relayUrl: string, displayName: string): void {
    this.disconnect();
    this.manualClose = false;
    this.displayName = displayName;
    this.currentWsUrl = httpToWsRelayUrl(relayUrl);
    this.reconnectAttempts = 0;
    this.openSocket();
  }

  disconnect(): void {
    this.manualClose = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.hooks.onLatency?.(null);
    this.setState("disconnected", undefined, 0);
  }

  reconnectNow(): void {
    if (!this.currentWsUrl || this.manualClose) return;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.terminate();
      this.ws = null;
    }
    this.reconnectAttempts = 0;
    this.hooks.onLatency?.(null);
    this.openSocket();
  }

  send(msg: DaemonToRelayMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private openSocket(): void {
    if (!this.currentWsUrl) return;
    this.stopHeartbeat();
    this.setState("connecting", undefined, this.reconnectAttempts);
    const ws = new WebSocket(this.currentWsUrl);
    this.ws = ws;

    ws.on("message", (raw) => {
      try {
        const json = JSON.parse(raw.toString("utf8"));
        const parsed = RelayToDaemonMessageSchema.safeParse(json);
        if (!parsed.success) return;
        const msg = parsed.data;
        this.lastActivityAt = Date.now();
        if (this.heartbeatTimeoutTimer) {
          clearTimeout(this.heartbeatTimeoutTimer);
          this.heartbeatTimeoutTimer = null;
        }

        if (msg.type === "pong") {
          const rtt = Math.max(0, Date.now() - msg.ts);
          this.hooks.onLatency?.(rtt);
          return;
        }

        if (msg.type === "auth.challenge") {
          const proof = signAuthChallenge(this.identity, msg.challenge, this.displayName);
          this.send({
            v: PROTOCOL_VERSION,
            type: "auth.response",
            proof,
          });
          return;
        }

        if (msg.type === "auth.ok") {
          this.reconnectAttempts = 0;
          this.setState("connected", undefined, 0);
          this.startHeartbeat(ws);
          this.send({ v: PROTOCOL_VERSION, type: "ping", ts: Date.now() });
          this.hooks.onAuthenticated();
          return;
        }

        this.hooks.onMessage(msg);
      } catch {
        // Ignore malformed frame
      }
    });

    ws.on("error", (err) => {
      this.setState("error", err.message, this.reconnectAttempts);
    });

    ws.on("close", () => {
      if (this.ws === ws) {
        this.ws = null;
        this.stopHeartbeat();
      }
      this.hooks.onLatency?.(null);
      if (this.manualClose) {
        this.setState("disconnected", undefined, 0);
        return;
      }
      const nextAttempt = this.reconnectAttempts + 1;
      const delayMs = Math.min(10_000, 500 * 2 ** this.reconnectAttempts);
      this.reconnectAttempts = nextAttempt;
      this.setState("disconnected", undefined, nextAttempt);
      this.reconnectTimer = setTimeout(() => {
        this.openSocket();
      }, delayMs);
    });
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;
    this.lastActivityAt = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      this.send({ v: PROTOCOL_VERSION, type: "ping", ts: Date.now() });
      if (this.heartbeatTimeoutTimer) {
        clearTimeout(this.heartbeatTimeoutTimer);
      }
      this.heartbeatTimeoutTimer = setTimeout(() => {
        this.heartbeatTimeoutTimer = null;
        if (this.ws === ws && Date.now() - this.lastActivityAt >= this.heartbeatTimeoutMs) {
          ws.terminate();
        }
      }, this.heartbeatTimeoutMs);
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatTimeoutTimer) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
  }

  private setState(
    next: RelayConnectionState,
    error?: string,
    reconnectAttempt?: number,
  ): void {
    this.state = next;
    this.hooks.onStateChange(next, error, reconnectAttempt);
  }
}
