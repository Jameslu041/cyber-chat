import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { UiToDaemonMessageSchema, type DaemonToUiMessage } from "@cyber-chat/protocol";
import { loadOrCreateIdentity, type LocalIdentity } from "@cyber-chat/core";
import { MAX_LOCAL_ATTACHMENT_BYTES } from "./attachment-cache.js";
import { DaemonController } from "./daemon-controller.js";

export interface LocalDaemonOptions {
  port?: number;
  defaultRelayUrl?: string;
  defaultRelayAccessToken?: string;
  displayName?: string;
  identity?: LocalIdentity;
  identityPath?: string;
  dbPath?: string;
  webDistDir?: string;
  autoJoin?: {
    relayUrl: string;
    roomId: string;
    inviteCode: string;
  };
}

export interface LocalDaemonInstance {
  httpUrl: string;
  wsUrl: string;
  uiUrl: string;
  port: number;
  sessionToken: string;
  controller: DaemonController;
  close(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function readRawBody(
  req: http.IncomingMessage,
  maxBytes: number = MAX_LOCAL_ATTACHMENT_BYTES,
): Promise<Buffer> {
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
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (!rejected) reject(err);
    });
  });
}

function isAuthorizedUiRequest(
  req: http.IncomingMessage,
  url: URL,
  sessionToken: string,
): boolean {
  const queryToken = url.searchParams.get("token");
  if (queryToken && queryToken === sessionToken) return true;
  const authHeader = req.headers.authorization ?? "";
  const match = authHeader.match(/^bearer\s+(.+)$/i);
  return Boolean(match?.[1] && match[1].trim() === sessionToken);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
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

export async function startLocalDaemon(
  options: LocalDaemonOptions = {},
): Promise<LocalDaemonInstance> {
  const port = options.port ?? 4173;
  const sessionToken = crypto.randomBytes(24).toString("hex");
  const internalToken = crypto.randomBytes(24).toString("hex");
  const identity = options.identity ?? loadOrCreateIdentity(options.identityPath);
  const uiSockets = new Set<WebSocket>();
  let localHttpUrl = `http://127.0.0.1:${port}`;

  const broadcastUi = (msg: DaemonToUiMessage) => {
    const serialized = JSON.stringify(msg);
    for (const ws of uiSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  };

  const controller = new DaemonController({
    identity,
    defaultRelayUrl: options.defaultRelayUrl ?? "http://127.0.0.1:8787",
    defaultRelayAccessToken: options.defaultRelayAccessToken,
    displayName: options.displayName,
    dbPath: options.dbPath,
    internalToken,
    autoJoin: options.autoJoin,
    getLocalHttpUrl: () => localHttpUrl,
    broadcastUi,
  });
  await controller.init();

  const webDistDir = options.webDistDir;

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    // Health endpoint
    if (req.method === "GET" && url.pathname === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, memberId: identity.memberId }));
      return;
    }

    // Upload an attachment (redacted & forwarded to Relay for room scope, or strictly local for DM scope)
    if (req.method === "POST" && url.pathname === "/api/local/attachments") {
      if (!isAuthorizedUiRequest(req, url, sessionToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      try {
        const data = await readRawBody(req, MAX_LOCAL_ATTACHMENT_BYTES);
        const scope = url.searchParams.get("scope") === "dm" ? "dm" : "room";
        const rawName = String(req.headers["x-file-name"] ?? url.searchParams.get("name") ?? "attachment");
        let name = "attachment";
        try {
          name = decodeURIComponent(rawName);
        } catch {
          name = rawName;
        }
        const mimeType =
          String(req.headers["content-type"] ?? "application/octet-stream")
            .split(";")[0]
            ?.trim() || "application/octet-stream";
        const attachment = await controller.handleLocalAttachmentUpload({
          scope,
          name,
          mimeType,
          data,
        });
        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ attachment }));
      } catch (err) {
        const status =
          typeof err === "object" && err && "statusCode" in err
            ? Number((err as { statusCode?: number }).statusCode) || 400
            : 400;
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    // Download an attachment (from local store or fetched transparently from Relay)
    const getLocalAtt =
      req.method === "GET"
        ? url.pathname.match(/^\/api\/local\/attachments\/([a-zA-Z0-9_-]+)$/)
        : null;
    if (getLocalAtt?.[1]) {
      if (!isAuthorizedUiRequest(req, url, sessionToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const scope = url.searchParams.get("scope") === "dm" ? "dm" : "room";
      try {
        const found = await controller.handleLocalAttachmentDownload(getLocalAtt[1], scope);
        if (!found) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Attachment not found" }));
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
        };
        if (forceDownload) {
          headers["content-disposition"] =
            `attachment; filename="${found.meta.name.replace(/["\r\n]/g, "_")}"`;
        }
        res.writeHead(200, headers);
        res.end(found.data);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    // Internal loopback-only escalation endpoint invoked by owner-dm-mcp.ts
    if (req.method === "POST" && url.pathname === "/internal/escalate") {
      if (req.headers.authorization !== `Bearer ${internalToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      try {
        const body = (await readJsonBody(req)) as {
          agentId?: string;
          question?: string;
          options?: string[];
          contextSummary?: string;
        };
        if (!body.agentId || !body.question) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "agentId and question are required" }));
          return;
        }
        const replyText = await controller.handlePrivateEscalationFromAgent({
          agentId: body.agentId,
          question: body.question,
          options: body.options,
          contextSummary: body.contextSummary,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ replyText }));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    // Serve built Web UI static assets when available
    if (webDistDir && fs.existsSync(webDistDir)) {
      const requested = url.pathname === "/" ? "/index.html" : url.pathname;
      const safePath = path.normalize(requested).replace(/^(\.\.(\/|\\|$))+/, "");
      let filePath = path.join(webDistDir, safePath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(webDistDir, "index.html");
      }
      if (fs.existsSync(filePath)) {
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }

    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("Cyber-Chat Local Daemon is running. Build apps/web to serve the UI.");
  });

  const wss = new WebSocketServer({ server: httpServer, path: "/local" });

  wss.on("connection", (ws: WebSocket, req) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const token = url.searchParams.get("token");
    if (token !== sessionToken) {
      ws.close(4001, "Invalid local daemon session token");
      return;
    }

    uiSockets.add(ws);
    ws.send(JSON.stringify(controller.getStateSnapshot()));

    ws.on("message", async (raw) => {
      try {
        const parsed = UiToDaemonMessageSchema.safeParse(JSON.parse(raw.toString("utf8")));
        if (!parsed.success) {
          ws.send(
            JSON.stringify({
              type: "local.toast",
              level: "error",
              message: `Invalid UI command: ${parsed.error.issues[0]?.message ?? "schema error"}`,
            } satisfies DaemonToUiMessage),
          );
          return;
        }
        await controller.handleUiMessage(parsed.data);
      } catch (err) {
        ws.send(
          JSON.stringify({
            type: "local.toast",
            level: "error",
            message: err instanceof Error ? err.message : String(err),
          } satisfies DaemonToUiMessage),
        );
      }
    });

    ws.on("close", () => {
      uiSockets.delete(ws);
    });
  });

  // Strictly bind to loopback 127.0.0.1 so local control plane is never exposed on LAN
  await new Promise<void>((resolve) => {
    httpServer.listen(port, "127.0.0.1", () => resolve());
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  localHttpUrl = `http://127.0.0.1:${actualPort}`;
  const wsUrl = `ws://127.0.0.1:${actualPort}/local?token=${sessionToken}`;
  const uiUrl = `${localHttpUrl}/?token=${sessionToken}`;

  return {
    httpUrl: localHttpUrl,
    wsUrl,
    uiUrl,
    port: actualPort,
    sessionToken,
    controller,
    async close() {
      await controller.dispose();
      await new Promise<void>((resolve) => {
        for (const ws of uiSockets) ws.terminate();
        uiSockets.clear();
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
