import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import {
  AttachmentKindSchema,
  DaemonToRelayMessageSchema,
  PROTOCOL_VERSION,
  SpeakingModeSchema,
  type RelayToDaemonMessage,
} from "@cyber-chat/protocol";
import { verifyAuthChallenge } from "@cyber-chat/core";
import { RoomCoordinator, type RelayClientConnection } from "./room-coordinator.js";
import { MAX_ATTACHMENT_BYTES, RelayAttachmentStore } from "./attachment-store.js";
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
  accessToken?: string;
  floorTimeoutMs?: number;
  mentionOrderWindowMs?: number;
  attachmentTtlMs?: number;
  attachmentMaxTotalBytes?: number;
  attachmentCleanupIntervalMs?: number;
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

function readRawBody(req: http.IncomingMessage, maxBytes: number = MAX_ATTACHMENT_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!rejected) {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", (err) => {
      if (!rejected) reject(err);
    });
  });
}

function isAuthorizedBearer(header: string | undefined, expectedToken: string): boolean {
  if (!header) return false;
  const match = header.match(/^bearer\s+(.+)$/i);
  if (!match?.[1]) return false;
  const actualBuf = Buffer.from(match[1].trim(), "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers":
      "content-type, authorization, x-room-invite-code, x-file-name, x-attachment-kind, x-redacted-count",
  });
  res.end(JSON.stringify(body));
}

export async function startRelayServer(
  options: RelayServerOptions = {},
): Promise<RelayServerInstance> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const startedAt = Date.now();
  const store = options.store ?? new SqliteRoomStore(options.dbPath ?? ":memory:");
  const attachmentStore = new RelayAttachmentStore(options.dbPath, {
    ttlMs: options.attachmentTtlMs,
    maxTotalBytes: options.attachmentMaxTotalBytes,
    cleanupIntervalMs: options.attachmentCleanupIntervalMs,
  });
  const accessToken = options.accessToken?.trim() || undefined;
  const rooms = new Map<string, RoomCoordinator>();

  async function getOrLoadRoom(roomId: string): Promise<RoomCoordinator | null> {
    const existing = rooms.get(roomId);
    if (existing) return existing;
    const config = await store.getRoom(roomId);
    if (!config) return null;
    const coordinator = new RoomCoordinator(config, store, {
      floorTimeoutMs: options.floorTimeoutMs,
      mentionOrderWindowMs: options.mentionOrderWindowMs,
    });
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
      const attStats = attachmentStore.stats();
      sendJson(res, 200, {
        ok: true,
        activeRooms: rooms.size,
        attachmentCount: attStats.count,
        attachmentBytes: attStats.totalBytes,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/rooms") {
      if (accessToken && !isAuthorizedBearer(req.headers.authorization, accessToken)) {
        sendJson(res, 401, { error: "Unauthorized: valid Relay access token required" });
        return;
      }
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
    const postAttMatch =
      req.method === "POST"
        ? url.pathname.match(/^\/api\/rooms\/([a-zA-Z0-9_-]+)\/attachments$/)
        : null;
    if (postAttMatch?.[1]) {
      const roomId = postAttMatch[1];
      const room = await store.getRoom(roomId);
      if (!room) {
        sendJson(res, 404, { error: "Room not found" });
        return;
      }
      const inviteHeader = String(req.headers["x-room-invite-code"] ?? "").trim();
      if (!inviteHeader || inviteHeader !== room.inviteCode) {
        sendJson(res, 401, { error: "Unauthorized: valid room invite code required" });
        return;
      }
      try {
        const data = await readRawBody(req, MAX_ATTACHMENT_BYTES);
        if (data.length === 0) {
          sendJson(res, 400, { error: "Empty attachment payload" });
          return;
        }
        const rawNameHeader = String(req.headers["x-file-name"] ?? "attachment");
        let name = "attachment";
        try {
          name = decodeURIComponent(rawNameHeader);
        } catch {
          name = rawNameHeader;
        }
        const mimeType =
          String(req.headers["content-type"] ?? "application/octet-stream")
            .split(";")[0]
            ?.trim() || "application/octet-stream";
        const kindParsed = AttachmentKindSchema.safeParse(req.headers["x-attachment-kind"]);
        const kind = kindParsed.success ? kindParsed.data : "file";
        const redactedCount = Math.max(
          0,
          Number.parseInt(String(req.headers["x-redacted-count"] ?? "0"), 10) || 0,
        );
        const textPreview =
          kind === "text" ? data.toString("utf8").slice(0, 4000) : undefined;
        const attachment = attachmentStore.save({
          roomId,
          name,
          mimeType,
          kind,
          data,
          redactedCount,
          textPreview,
        });
        sendJson(res, 201, { attachment });
      } catch (err) {
        const status =
          typeof err === "object" && err && "statusCode" in err
            ? Number((err as { statusCode?: number }).statusCode) || 400
            : 400;
        sendJson(res, status, {
          error: err instanceof Error ? err.message : "Failed to save attachment",
        });
      }
      return;
    }

    const getAttMatch =
      req.method === "GET"
        ? url.pathname.match(/^\/api\/rooms\/([a-zA-Z0-9_-]+)\/attachments\/([a-zA-Z0-9_-]+)$/)
        : null;
    if (getAttMatch?.[1] && getAttMatch[2]) {
      const roomId = getAttMatch[1];
      const attachmentId = getAttMatch[2];
      const room = await store.getRoom(roomId);
      if (!room) {
        sendJson(res, 404, { error: "Room not found" });
        return;
      }
      const invite =
        String(req.headers["x-room-invite-code"] ?? url.searchParams.get("inviteCode") ?? "").trim();
      if (!invite || invite !== room.inviteCode) {
        sendJson(res, 401, { error: "Unauthorized: valid room invite code required" });
        return;
      }
      const found = attachmentStore.get(roomId, attachmentId);
      if (!found) {
        sendJson(res, 404, { error: "Attachment not found" });
        return;
      }
      const lowerMime = found.meta.mimeType.toLowerCase();
      const forceDownload =
        lowerMime.includes("svg") || lowerMime.includes("html") || lowerMime.includes("xml");
      const headers: Record<string, string | number> = {
        "content-type": forceDownload ? "application/octet-stream" : found.meta.mimeType,
        "content-length": found.data.length,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=3600",
        "access-control-allow-origin": "*",
      };
      if (forceDownload) {
        headers["content-disposition"] =
          `attachment; filename="${found.meta.name.replace(/["\r\n]/g, "_")}"`;
      }
      res.writeHead(200, headers);
      res.end(found.data);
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
              vendor: msg.vendor,
              model: msg.model,
              reasoningEffort: msg.reasoningEffort,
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
              attachments: msg.attachments,
              replyTo: msg.replyTo,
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
          case "agent.control.result": {
            const allowed = coordinator.handleControlResult(authedConn.memberId, {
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
            if (!allowed) {
              sendMsg({
                v: PROTOCOL_VERSION,
                type: "error",
                code: "FORBIDDEN",
                message: "Only the target agent owner may publish control results",
              });
            }
            break;
          }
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
      attachmentStore.close();
      await store.close();
    },
  };
}
