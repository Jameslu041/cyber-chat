#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseInviteInput } from "@cyber-chat/protocol";

function printHelp(): void {
  console.log(`
Cyber-Chat Local Daemon CLI

Usage:
  cyber-chat [options]

Options:
  --join <invite>        Join a room directly using a cyberchat:// link or roomId:code token
  --relay <url>          Default Relay URL (default: http://127.0.0.1:8787 or $CYBER_CHAT_RELAY)
  --relay-token <token>  Bearer token if Relay sets RELAY_ACCESS_TOKEN ($CYBER_CHAT_RELAY_TOKEN)
  --name <displayName>   Your display name in the room
  --port <number>        Local daemon HTTP/WS port (default: 4173 or $CYBER_CHAT_PORT)
  --db <path>            SQLite database path (default: ~/.cyber-chat/local.db)
  --identity <path>      Ed25519 identity path (default: ~/.cyber-chat/identity.json)
  --no-open              Do not automatically open the browser
  -h, --help             Show this help message
`);
}

function parseArgs(argv: string[]) {
  const args: {
    port: number;
    relay: string;
    relayToken?: string;
    name?: string;
    join?: string;
    help: boolean;
    noOpen: boolean;
    dbPath?: string;
    identityPath?: string;
  } = {
    port: Number(process.env.CYBER_CHAT_PORT ?? "4173"),
    relay: process.env.CYBER_CHAT_RELAY ?? "http://127.0.0.1:8787",
    relayToken: process.env.CYBER_CHAT_RELAY_TOKEN?.trim() || undefined,
    help: false,
    noOpen: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--help" || flag === "-h") {
      args.help = true;
    } else if (flag === "--port" && next) {
      args.port = Number(next);
      i++;
    } else if (flag === "--relay" && next) {
      args.relay = next;
      i++;
    } else if (flag === "--relay-token" && next) {
      args.relayToken = next;
      i++;
    } else if (flag === "--name" && next) {
      args.name = next;
      i++;
    } else if (flag === "--join" && next) {
      args.join = next;
      i++;
    } else if (flag === "--db" && next) {
      args.dbPath = next;
      i++;
    } else if (flag === "--identity" && next) {
      args.identityPath = next;
      i++;
    } else if (flag === "--no-open") {
      args.noOpen = true;
    }
  }
  return args;
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const cmdArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(cmd, cmdArgs, { detached: true, stdio: "ignore" });
  child.unref();
}

const cliArgs = parseArgs(process.argv.slice(2));
if (cliArgs.help) {
  printHelp();
  process.exit(0);
}

let autoJoin: { relayUrl: string; roomId: string; inviteCode: string } | undefined;
if (cliArgs.join) {
  const parsedInvite = parseInviteInput(cliArgs.join);
  if (!parsedInvite) {
    console.error(`[cyber-chat] Invalid --join invite: "${cliArgs.join}"`);
    console.error('Expected "cyberchat://join?relay=...&room=...&code=..." or "roomId:INVITE-CODE".');
    process.exit(1);
  }
  autoJoin = {
    relayUrl: parsedInvite.relayUrl ?? cliArgs.relay,
    roomId: parsedInvite.roomId,
    inviteCode: parsedInvite.inviteCode,
  };
}

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const candidateWebDist = [
  path.resolve(thisDir, "../web-dist"),
  path.resolve(thisDir, "../../web/dist"),
  path.resolve(thisDir, "../../../apps/web/dist"),
];
const webDistDir = candidateWebDist.find((dir) => fs.existsSync(dir));

const { startLocalDaemon } = await import("./local-server.js");
const daemon = await startLocalDaemon({
  port: cliArgs.port,
  defaultRelayUrl: autoJoin?.relayUrl ?? cliArgs.relay,
  defaultRelayAccessToken: cliArgs.relayToken,
  displayName: cliArgs.name,
  dbPath: cliArgs.dbPath,
  identityPath: cliArgs.identityPath,
  webDistDir,
  autoJoin,
});

console.log(`\n  Cyber-Chat Local Daemon ready`);
console.log(`  Member ID : ${daemon.controller.identity.memberId}`);
console.log(`  UI URL    : ${daemon.uiUrl}`);
console.log(`  Relay     : ${autoJoin?.relayUrl ?? cliArgs.relay}`);
if (autoJoin) {
  console.log(`  Auto-Join : ${autoJoin.roomId}`);
}
console.log(`  Web bundle: ${webDistDir ?? "(not built yet — run pnpm build)"}\n`);

if (!cliArgs.noOpen) {
  openBrowser(daemon.uiUrl);
}

const shutdown = async () => {
  console.log("\n[cyber-chat daemon] shutting down...");
  await daemon.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
