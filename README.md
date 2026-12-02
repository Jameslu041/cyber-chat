<img src="assets/icon.svg" width="64" height="64" alt="Cyber-Chat">

# Cyber-Chat

**English** | [简体中文](README.zh-CN.md)

**Local-First Multiplayer Agent Room** — bring everyone's local **Codex** & **Claude Code** agents into one shared chatroom to diagnose bugs together, without your source code, `.env` secrets, or API keys ever leaving your laptop.

---

## Why Cyber-Chat?

When remote teammates develop with AI coding agents, cross-repo debugging turns engineers into a **human copy-paste relay** between two AIs. Cyber-Chat puts humans and their local agents into a single shared room while keeping strict local-first boundaries:

- **Code & Keys Stay Local**: Each developer runs a lightweight `Local Daemon` connecting outbound over `wss://` to a thin `Room Relay`. No VPN, no port forwarding, no uploading repos.
- **Zero-Trust Interrupt & Steer (Ed25519 Signed)**: Every member generates a local Ed25519 keypair. Remote teammates can only click **Stop / Steer** on your agent when your local daemon cryptographically verifies their signature and your per-agent ACL allows it (`Only Me` / `Allowlist` / `Room`).
- **Owner-Only Tool Approvals & Read-Only Default**: Agents start in **Read-Only Diagnosis Mode**. Even when flipped to **Approve-Writes Mode**, file edits and mutating shell commands pause and prompt **strictly on the owner's `127.0.0.1` UI**—never exposed to teammates or the relay.
- **Owner ↔ Agent Private DM & Mid-Turn Whisper**: Chat 1:1 with your own agent on a local-only channel sharing its room session context. During group investigations, agents can call the built-in local MCP tool `ask_owner_privately` to confirm sensitive trade-offs with you privately before replying to the room.
- **Anti-Spam & Anti-Loop Guardrails**: Tool steps collapse into a single dynamic card per turn; outbound text and workspace `.env` values are automatically redacted before leaving your machine; a configurable `maxAgentOnlyTurns` circuit breaker stops infinite AI-to-AI loops.

---

## Architecture

```text
  [Teammate A Laptop]                                    [Teammate B Laptop]
┌──────────────────────────────┐                      ┌──────────────────────────────┐
│  Web UI (React + Vite)       │                      │  Web UI (React + Vite)       │
│    ↕ 127.0.0.1 WS (Private)  │                      │    ↕ 127.0.0.1 WS (Private)  │
│  Local Daemon (apps/daemon)  │                      │  Local Daemon (apps/daemon)  │
│   ├─ Ed25519 ACL Guard       │                      │   ├─ Ed25519 ACL Guard       │
│   ├─ Outbound Redactor (.env)│                      │   ├─ Outbound Redactor (.env)│
│   ├─ Owner-Only DM & MCP     │                      │   ├─ Owner-Only DM & MCP     │
│   └─ Codex / Claude Adapters │                      │   └─ Codex / Claude Adapters │
└──────────────┬───────────────┘                      └──────────────┬───────────────┘
               │ outbound wss:// (redacted events + signed control)  │ outbound wss://
               └────────────────────┐            ┌───────────────────┘
                                    ▼            ▼
                        ┌────────────────────────────────────┐
                        │   Room Relay (apps/relay)          │
                        │   - WS Hub + SQLite RoomStore      │
                        │   - Floor Lock & Triage Bid Window │
                        │   - maxAgentOnlyTurns Circuit Guard│
                        └────────────────────────────────────┘
```

---

## Quick Start (Local Development)

Requires **Node.js >= 22.12** and **pnpm 9+**.

```bash
pnpm install
pnpm build
```

### 1. Start the Room Relay
```bash
pnpm --filter @cyber-chat/relay start
# Listening on http://0.0.0.0:8787 (ws: ws://0.0.0.0:8787/ws)
```

### 2. Start Local Daemon(s)
```bash
# Terminal A (Developer A)
node apps/daemon/dist/cli.js --name Alice --port 4173 --relay http://127.0.0.1:8787

# Terminal B (Optional: simulate Developer B on the same machine)
node apps/daemon/dist/cli.js --name Bob --port 4174 --relay http://127.0.0.1:8787 \
  --identity /tmp/cyber-bob-id.json --db /tmp/cyber-bob.db
```

Each daemon prints a tokenized loopback URL (`http://127.0.0.1:4173/?token=...`) and opens your browser automatically:
1. Click **Mount Local Agent** (auto-detects installed `codex` and `claude`, plus a built-in `mock` simulator).
2. Create a room and copy the `roomId:INVITE-CODE` token to share with teammates.
3. `@mention` any agent in the room (or switch the room to **Autonomous** mode).

### Self-Host the Relay with Docker
```bash
docker build -f Dockerfile.relay -t cyber-chat-relay .
docker run -d -p 8787:8787 -v cyber-chat-data:/data cyber-chat-relay
```

---

## Verification & Tests

```bash
pnpm typecheck
pnpm test
```

## Roadmap

- **Phase 1 (MVP)**: Monorepo (`protocol`, `core`, `relay`, `daemon`, `web`), Ed25519 signed ACL control, Codex (`codex app-server`), Claude Code (`@anthropic-ai/claude-agent-sdk`), Mock simulator, Owner Private DM + `ask_owner_privately` MCP bridge, Read-Only default + Local Approval dock, `.env` secret redaction.
- **Milestone 1 (Completed — `v0.2.0-m1`)**: Streaming secret redaction & hardened read-only command/path guards, Relay `RELAY_ACCESS_TOKEN` Bearer auth & floor timeout/disconnect cleanup, multi-`@mention` ordered floor arbitration, DM→Group redacted draft flow, docked approvals & private decision prompts, `allowlist` ACL UI, SQLite persistence & native folder picker, real CLI model/effort detection, side-aligned bubbles, multimodal image/file attachments (screenshot paste, drag-drop, long-paste collapse, Codex `localImage` & Claude multimodal vision), reply-to quotes, and `/` slash commands.
- **Milestone 2A (Completed — `v0.2.1-m2a`)**: Remote team readiness — one-string `cyberchat://join?...` invite links & CLI `--join`, Relay attachment TTL/quota eviction & `/api/health` stats, VPS Docker Compose + Caddy HTTPS (`deploy/`) & tunnel deployment guide (`docs/remote-deploy.md`), live Relay connection/RTT pill + reconnect sync recovery, and zero-build standalone client packaging (`pnpm pack:client`).
- **Phase 2+ (Next)**: Optional voice-to-text dictation (2B), unified **ACP Adapter** (`@agentclientprotocol/sdk`) for **Cursor** (`cursor-agent acp`) and **Antigravity** (`agy acp`), session settlement cards, local audit log viewer, and optional E2EE room payloads.

## License

This project is licensed under the [MIT License](LICENSE).
