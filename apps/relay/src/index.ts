import path from "node:path";
import os from "node:os";
import { startRelayServer } from "./server.js";

const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? "8787");
const dbPath =
  process.env.DB_PATH ?? path.join(os.homedir(), ".cyber-chat", "relay.db");
const accessToken = process.env.RELAY_ACCESS_TOKEN?.trim() || undefined;

const server = await startRelayServer({ host, port, dbPath, accessToken });
console.log(`[cyber-chat relay] listening on ${server.httpUrl} (ws: ${server.wsUrl})`);
console.log(`[cyber-chat relay] sqlite db: ${dbPath}`);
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
