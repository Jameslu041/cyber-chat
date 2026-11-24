import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { UiToDaemonMessageSchema, type DaemonToUiMessage } from "@cyber-chat/protocol";
import { loadOrCreateIdentity, type LocalIdentity } from "@cyber-chat/core";
import { DaemonController } from "./daemon-controller.js";

export interface LocalDaemonOptions {
  port?: number;
  defaultRelayUrl?: string;
  displayName?: string;
  identity?: LocalIdentity;
  identityPath?: string;
  dbPath?: string;
  webDistDir?: string;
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
    displayName: options.displayName,
    dbPath: options.dbPath,
    internalToken,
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
