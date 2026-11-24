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
  onStateChange: (state: RelayConnectionState, error?: string) => void;
  onMessage: (msg: RelayToDaemonMessage) => void;
  onAuthenticated: () => void;
}

export function httpToWsRelayUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  if (!url.pathname || url.pathname === "/") {
    url.pathname = "/ws";
  }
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
  private reconnectAttempts = 0;
  private currentWsUrl: string | null = null;
  private displayName = "Developer";

  constructor(
    private readonly identity: LocalIdentity,
    private readonly hooks: RelayClientHooks,
  ) {}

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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.setState("disconnected");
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
    this.setState("connecting");
    const ws = new WebSocket(this.currentWsUrl);
    this.ws = ws;

    ws.on("message", (raw) => {
      try {
        const json = JSON.parse(raw.toString("utf8"));
        const parsed = RelayToDaemonMessageSchema.safeParse(json);
        if (!parsed.success) return;
        const msg = parsed.data;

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
          this.setState("connected");
          this.hooks.onAuthenticated();
          return;
        }

        this.hooks.onMessage(msg);
      } catch {
        // Ignore malformed frame
      }
    });

    ws.on("error", (err) => {
      this.setState("error", err.message);
    });

    ws.on("close", () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      if (this.manualClose) {
        this.setState("disconnected");
        return;
      }
      this.setState("disconnected");
      const delayMs = Math.min(10_000, 500 * 2 ** this.reconnectAttempts);
      this.reconnectAttempts += 1;
      this.reconnectTimer = setTimeout(() => {
        this.openSocket();
      }, delayMs);
    });
  }

  private setState(next: RelayConnectionState, error?: string): void {
    this.state = next;
    this.hooks.onStateChange(next, error);
  }
}
