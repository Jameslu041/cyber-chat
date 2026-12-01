import path from "node:path";
import os from "node:os";
import { startRelayServer } from "./server.js";

const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? "8787");
const dbPath =
  process.env.DB_PATH ?? path.join(os.homedir(), ".cyber-chat", "relay.db");
const accessToken = process.env.RELAY_ACCESS_TOKEN?.trim() || undefined;
const ttlHours = Number(process.env.ATTACHMENT_TTL_HOURS ?? "168");
const maxTotalMb = Number(process.env.ATTACHMENT_MAX_TOTAL_MB ?? "500");

const server = await startRelayServer({
  host,
  port,
  dbPath,
  accessToken,
  ...(Number.isFinite(ttlHours) && ttlHours >= 0
    ? { attachmentTtlMs: ttlHours * 60 * 60 * 1000 }
    : {}),
  ...(Number.isFinite(maxTotalMb) && maxTotalMb >= 0
    ? { attachmentMaxTotalBytes: maxTotalMb * 1024 * 1024 }
    : {}),
});
console.log(`[cyber-chat relay] listening on ${server.httpUrl} (ws: ${server.wsUrl})`);
console.log(`[cyber-chat relay] sqlite db: ${dbPath}`);
console.log(
  `[cyber-chat relay] attachments limit: TTL=${ttlHours}h, MaxTotal=${maxTotalMb}MB`,
);
if (accessToken) {
  console.log("[cyber-chat relay] room creation auth: enabled (RELAY_ACCESS_TOKEN)");
}

const shutdown = async () => {
  console.log("\n[cyber-chat relay] shutting down...");
  await server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
