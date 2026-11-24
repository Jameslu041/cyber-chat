import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import {
  DaemonToRelayMessageSchema,
  PROTOCOL_VERSION,
  SpeakingModeSchema,
  type RelayToDaemonMessage,
} from "@cyber-chat/protocol";
import { verifyAuthChallenge } from "@cyber-chat/core";
import { RoomCoordinator, type RelayClientConnection } from "./room-coordinator.js";
import type { RoomStore } from "./store/room-store.js";
import { SqliteRoomStore } from "./store/sqlite-store.js";

const CreateRoomBodySchema = z.object({
  name: z.string().min(1).max(80),
  speakingMode: SpeakingModeSchema.optional(),
  maxAgentOnlyTurns: z.number().int().min(1).max(20).optional(),
  floorBidWindowMs: z.number().int().min(50).max(5000).optional(),
  allowAutoChaining: z.boolean().optional(),
});

export interface RelayServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  store?: RoomStore;
}

export interface RelayServerInstance {
  httpUrl: string;
  wsUrl: string;
  port: number;
  store: RoomStore;
  close(): Promise<void>;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(JSON.stringify(body));
}

export async function startRelayServer(
  options: RelayServerOptions = {},
): Promise<RelayServerInstance> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const store = options.store ?? new SqliteRoomStore(options.dbPath ?? ":memory:");
  const rooms = new Map<string, RoomCoordinator>();

  async function getOrLoadRoom(roomId: string): Promise<RoomCoordinator | null> {
    const existing = rooms.get(roomId);
    if (existing) return existing;
    const config = await store.getRoom(roomId);
    if (!config) return null;
    const coordinator = new RoomCoordinator(config, store);
    rooms.set(roomId, coordinator);
    return coordinator;
  }

  const httpServer = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      sendJson(res, 204, {});
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (req.method === "GET" && url.pathname === "/api/health") {
      sendJson(res, 200, { ok: true, activeRooms: rooms.size });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/rooms") {
      try {
        const raw = await readJsonBody(req);
        const parsed = CreateRoomBodySchema.parse(raw);
        const room = await store.createRoom(parsed);
        sendJson(res, 201, { room });
      } catch (err) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : "Invalid room payload",
        });
      }
      return;
    }
    sendJson(res, 404, { error: "Not found" });
  });

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  wss.on("connection", (ws: WebSocket) => {
    const connectionId = `conn_${crypto.randomUUID()}`;
    const challenge = crypto.randomBytes(24).toString("hex");
    let authedConn: RelayClientConnection | null = null;
    let joinedRoomId: string | null = null;

    const sendMsg = (msg: RelayToDaemonMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    sendMsg({
      v: PROTOCOL_VERSION,
      type: "auth.challenge",
      challenge,
    });

    ws.on("message", async (rawData) => {
      try {
        const parsedJson = JSON.parse(rawData.toString("utf8"));
        const parsed = DaemonToRelayMessageSchema.safeParse(parsedJson);
        if (!parsed.success) {
          sendMsg({
            v: PROTOCOL_VERSION,
            type: "error",
            code: "INVALID_MESSAGE",
            message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
          });
          return;
        }
        const msg = parsed.data;

        if (msg.type === "ping") {
          sendMsg({ v: PROTOCOL_VERSION, type: "pong", ts: msg.ts });
          return;
        }

        if (msg.type === "auth.response") {
          const valid = verifyAuthChallenge(msg.proof, challenge);
          if (!valid) {
            sendMsg({
              v: PROTOCOL_VERSION,
              type: "error",
              code: "AUTH_FAILED",
              message: "Invalid Ed25519 challenge signature",
            });
            ws.close(4001, "Auth failed");
            return;
          }
          authedConn = {
            connectionId,
            memberId: msg.proof.memberId,
            displayName: msg.proof.displayName,
            publicKeyB64: msg.proof.publicKeyB64,
            send: sendMsg,
          };
          sendMsg({
            v: PROTOCOL_VERSION,
            type: "auth.ok",
            memberId: authedConn.memberId,
          });
          return;
        }

        if (!authedConn) {
          sendMsg({
            v: PROTOCOL_VERSION,
            type: "error",
            code: "UNAUTHENTICATED",
            message: "Complete auth.response before sending room frames",
          });
          return;
        }

        if (msg.type === "room.join") {
          const coordinator = await getOrLoadRoom(msg.roomId);
          if (!coordinator) {
            sendMsg({
              v: PROTOCOL_VERSION,
              type: "error",
              code: "ROOM_NOT_FOUND",
              message: `Room ${msg.roomId} does not exist`,
            });
            return;
          }
          if (coordinator.roomConfig.inviteCode !== msg.inviteCode.trim()) {
            sendMsg({
              v: PROTOCOL_VERSION,
              type: "error",
              code: "INVALID_INVITE",
              message: "Invalid room invite code",
            });
            return;
          }
          if (joinedRoomId && joinedRoomId !== msg.roomId) {
            const prev = rooms.get(joinedRoomId);
            await prev?.removeConnection(connectionId);
          }
          joinedRoomId = msg.roomId;
          authedConn.displayName = msg.displayName;
          await coordinator.addConnection(authedConn, msg.displayName);
          return;
        }

        if (msg.type === "room.leave") {
          if (joinedRoomId === msg.roomId) {
            const room = rooms.get(msg.roomId);
            await room?.removeConnection(connectionId);
            joinedRoomId = null;
          }
          return;
        }

        const roomId =
          msg.type === "agent.control" ? msg.envelope.roomId : msg.roomId;
        if (!joinedRoomId || joinedRoomId !== roomId) {
          sendMsg({
            v: PROTOCOL_VERSION,
            type: "error",
            code: "NOT_IN_ROOM",
            message: "Join the room before sending room events",
          });
          return;
        }

        const coordinator = rooms.get(roomId);
        if (!coordinator) return;

        switch (msg.type) {
          case "room.config.update":
            await coordinator.updateConfig({
              speakingMode: msg.speakingMode,
              maxAgentOnlyTurns: msg.maxAgentOnlyTurns,
              allowAutoChaining: msg.allowAutoChaining,
            });
            break;
          case "room.circuit.resume":
            coordinator.resumeCircuit(msg.grantExtraTurns);
            break;
          case "agent.register":
            coordinator.registerAgent(authedConn, msg.agent);
            break;
          case "agent.update":
            coordinator.updateAgent(authedConn.memberId, msg.agentId, {
              interruptPolicy: msg.interruptPolicy,
              interruptAllowlist: msg.interruptAllowlist,
              safetyMode: msg.safetyMode,
              repoSummary: msg.repoSummary,
            });
            break;
          case "agent.unregister":
            await coordinator.unregisterAgent(msg.agentId, authedConn.memberId);
            break;
          case "agent.status":
            coordinator.updateAgentStatus(
              authedConn.memberId,
              msg.agentId,
              msg.status,
              msg.statusDetail,
            );
            break;
          case "chat.send":
            await coordinator.handleHumanMessage(authedConn, {
              text: msg.text,
              mentions: msg.mentions,
              redactedCount: msg.redactedCount,
              sourceDmAgentHandle: msg.sourceDmAgentHandle,
            });
            break;
          case "floor.request":
            coordinator.handleFloorRequest(authedConn, msg);
            break;
          case "floor.release":
            coordinator.handleFloorRelease(authedConn.memberId, msg.agentId, msg.turnId);
            break;
          case "agent.turn.start":
            await coordinator.handleTurnStart(authedConn.memberId, msg);
            break;
          case "agent.turn.activity":
            await coordinator.handleTurnActivity(
              authedConn.memberId,
              msg.turnId,
              msg.agentId,
              msg.step,
            );
            break;
          case "agent.turn.delta":
            coordinator.handleTurnDelta(
              authedConn.memberId,
              msg.turnId,
              msg.agentId,
              msg.textDelta,
              msg.redactedCount,
            );
            break;
          case "agent.turn.end":
            await coordinator.handleTurnEnd(authedConn.memberId, msg);
            break;
          case "agent.control":
            if (msg.envelope.actorMemberId !== authedConn.memberId) {
              sendMsg({
                v: PROTOCOL_VERSION,
                type: "error",
                code: "ACTOR_MISMATCH",
                message: "Control envelope actorMemberId does not match authenticated member",
              });
              return;
            }
            coordinator.forwardSignedControl(authedConn, msg.envelope);
            break;
          case "agent.control.result":
            coordinator.broadcastControlResult({
              v: PROTOCOL_VERSION,
              type: "agent.control.result",
              roomId: msg.roomId,
              controlId: msg.controlId,
              targetAgentId: msg.targetAgentId,
              targetAgentHandle: msg.targetAgentHandle,
              actorMemberId: msg.actorMemberId,
              actorDisplayName: msg.actorDisplayName,
              kind: msg.kind,
              accepted: msg.accepted,
              reason: msg.reason,
            });
            break;
        }
      } catch (err) {
        sendMsg({
          v: PROTOCOL_VERSION,
          type: "error",
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : "Failed to process message",
        });
      }
    });

    ws.on("close", async () => {
      if (joinedRoomId) {
        const coordinator = rooms.get(joinedRoomId);
        await coordinator?.removeConnection(connectionId);
        if (coordinator?.isEmpty()) {
          coordinator.dispose();
          rooms.delete(joinedRoomId);
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => resolve());
  });

  const address = httpServer.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const httpUrl = `http://${host}:${actualPort}`;
  const wsUrl = `ws://${host}:${actualPort}/ws`;

  return {
    httpUrl,
    wsUrl,
    port: actualPort,
    store,
    async close() {
      for (const room of rooms.values()) {
        room.dispose();
      }
      rooms.clear();
      await new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await store.close();
    },
  };
}
