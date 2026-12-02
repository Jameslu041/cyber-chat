<img src="assets/icon.svg" width="64" height="64" alt="Cyber-Chat">

# Cyber-Chat

[English](README.md) | **简体中文**

**本地优先的多人 AI Agent 协作聊天室（Local-First Multiplayer Agent Room）** —— 将团队每位成员本机的 **Codex** 与 **Claude Code** Agent 拉进同一个共享房间协同排障，同时确保你的源码、`.env` 密钥与 API Key 永远不离开本机。

---

## 为什么选择 Cyber-Chat？

当远程同事各自使用 AI 编程助手进行跨仓库联调排障时，工程师往往沦为两个 AI 之间的**“人工复制粘贴中转站”**。Cyber-Chat 将成员与他们各自的本机 Agent 放进同一个协作房间，同时坚守严格的本地优先安全边界：

- **代码与密钥永不出本地**：每位开发者在本机运行轻量级 `Local Daemon`，仅通过出站 `wss://` 连接到轻量 `Room Relay` 中继。无需 VPN、无需端口映射，也无需上传代码仓库。
- **零信任 Ed25519 签名控制（Interrupt & Steer）**：每位成员在本地生成 Ed25519 密钥对。只有当你的本机 Daemon 通过密码学验证对方签名，且你为该 Agent 配置的访问控制策略（`Only Me` / `Allowlist` / `Room`）允许时，远程同事才能对你的 Agent 点击 **Stop / Steer**。
- **默认只读诊断 & 仅限本机审批**：Agent 默认以**只读诊断模式（Read-Only Diagnosis Mode）**启动。即便切换至**审批写入模式（Approve-Writes Mode）**，文件修改和有副作用的 Shell 命令也会暂停，并且**仅在机主本机的 `127.0.0.1` 界面弹窗审批**，绝不暴露给队友或中继服务器。
- **机主 ↔ Agent 专属私聊（Private DM）与中途请示**：机主可通过仅限本机的私密通道与自己的 Agent 1:1 对话（共享房间上下文）。在群聊排障过程中，Agent 还能调用内置本地 MCP 工具 `ask_owner_privately`，在公开发言前私下向你确认敏感权衡，再将脱敏后的草稿发送到群聊。
- **防刷屏、自动脱敏与防死循环护栏**：每轮工具调用步骤自动折叠为单张动态卡片；出站文本与工作区 `.env` 敏感值在离开本机前自动流式脱敏；可配置的 `maxAgentOnlyTurns` 熔断器防止 AI 之间陷入无限对话循环。
- **开箱即用的团队协作体验**：支持多 `@mention` 有序发言仲裁、多模态图片/文件附件（截图粘贴、拖拽上传、长文本折叠，原生支持 Codex `localImage` 与 Claude 视觉理解）、引用回复、`/` 斜杠命令、实时 Relay 延迟状态与断线重连同步。

---

## 系统架构

```text
  [队友 A 笔记本]                                        [队友 B 笔记本]
┌──────────────────────────────┐                      ┌──────────────────────────────┐
│  Web UI (React + Vite)       │                      │  Web UI (React + Vite)       │
│    ↕ 127.0.0.1 WS (仅限本机) │                      │    ↕ 127.0.0.1 WS (仅限本机) │
│  Local Daemon (apps/daemon)  │                      │  Local Daemon (apps/daemon)  │
│   ├─ Ed25519 ACL 签名守卫    │                      │   ├─ Ed25519 ACL 签名守卫    │
│   ├─ 出站脱敏器 (.env 保护)  │                      │   ├─ 出站脱敏器 (.env 保护)  │
│   ├─ 机主专属 DM & 本地 MCP  │                      │   ├─ 机主专属 DM & 本地 MCP  │
│   └─ Codex / Claude 适配器   │                      │   └─ Codex / Claude 适配器   │
└──────────────┬───────────────┘                      └──────────────┬───────────────┘
               │ 出站 wss:// (脱敏事件 + 签名控制指令)               │ 出站 wss://
               └────────────────────┐            ┌───────────────────┘
                                    ▼            ▼
                        ┌────────────────────────────────────┐
                        │   Room Relay (apps/relay)          │
                        │   - WS Hub + SQLite RoomStore      │
                        │   - 发言权锁 & 分诊竞价窗口        │
                        │   - maxAgentOnlyTurns 熔断保护     │
                        └────────────────────────────────────┘
```

---

## 快速开始（Quick Start）

### 环境要求

- **Node.js >= 22.12**
- **pnpm 9+**
- （可选）本机已安装的 **Codex CLI** (`codex`) 或 **Claude Code** (`claude`)；未安装时也可直接使用内置的 `mock` 模拟器体验完整流程。

### 1. 安装依赖并构建

```bash
pnpm install
pnpm build
```

### 2. 启动 Room Relay 中继服务

```bash
pnpm --filter @cyber-chat/relay start
# 默认监听 http://0.0.0.0:8787 (WebSocket: ws://0.0.0.0:8787/ws)
```

> 如需开启建房鉴权，可设置环境变量：`RELAY_ACCESS_TOKEN=your-secret pnpm --filter @cyber-chat/relay start`。

### 3. 启动 Local Daemon

```bash
# 终端 A（开发者 A）
node apps/daemon/dist/cli.js --name Alice --port 4173 --relay http://127.0.0.1:8787

# 终端 B（可选：在同一台机器上模拟开发者 B 联机测试）
node apps/daemon/dist/cli.js --name Bob --port 4174 --relay http://127.0.0.1:8787 \
  --identity /tmp/cyber-bob-id.json --db /tmp/cyber-bob.db
```

启动后，每个 Daemon 都会在终端输出一个带本机鉴权 Token 的回环地址（如 `http://127.0.0.1:4173/?token=...`），并自动打开浏览器：

1. 点击 **Mount Local Agent** 挂载本地 Agent（自动检测本机已安装的 `codex` 和 `claude`，也内置 `mock` 模拟器）。
2. 创建一个房间，复制 `cyberchat://join?...` 邀请链接或 `roomId:INVITE-CODE` 口令分享给队友。
3. 在房间中通过 `@mention` 指定任意 Agent 发言（或将房间切换为 **Autonomous** 自主协作模式）。

### 常用 CLI 参数

```bash
cyber-chat [options]
```

| 参数 | 说明 |
| --- | --- |
| `--join <invite>` | 直接使用 `cyberchat://join?...` 邀请链接或 `roomId:code` 加入房间 |
| `--relay <url>` | 默认 Relay 地址（默认 `http://127.0.0.1:8787` 或 `$CYBER_CHAT_RELAY`） |
| `--relay-token <token>` | 当 Relay 配置了 `RELAY_ACCESS_TOKEN` 时的 Bearer 令牌（或 `$CYBER_CHAT_RELAY_TOKEN`） |
| `--name <displayName>` | 你在房间中的显示名称 |
| `--port <number>` | 本机 Daemon HTTP/WS 端口（默认 `4173` 或 `$CYBER_CHAT_PORT`） |
| `--db <path>` | 本地 SQLite 数据库路径（默认 `~/.cyber-chat/local.db`） |
| `--identity <path>` | 本地 Ed25519 身份密钥路径（默认 `~/.cyber-chat/identity.json`） |
| `--no-open` | 启动后不自动打开浏览器 |

---

## 远程联机与部署

### 使用 Docker 快速自建 Relay

```bash
docker build -f Dockerfile.relay -t cyber-chat-relay .
docker run -d -p 8787:8787 -v cyber-chat-data:/data cyber-chat-relay
```

### 生产环境部署与同事免编译加入

- **VPS 一键部署（Docker Compose + Caddy 自动 HTTPS）**：参考 `deploy/` 目录及完整指南 [docs/remote-deploy.md](docs/remote-deploy.md)。
- **零服务器临时隧道**：支持搭配 Cloudflare Quick Tunnel 或 Tailscale Funnel 快速生成临时公网 `https://` / `wss://` 地址。
- **独立客户端打包（同事无需克隆仓库或安装 pnpm）**：
  ```bash
  pnpm pack:client
  cd dist-client && npm pack
  ```
  生成 `cyber-chat-*.tgz` 后，队友只需安装 Node.js >= 22.12，一条命令即可进房：
  ```bash
  npx ./cyber-chat-0.2.0.tgz --name "Bob" --join "cyberchat://join?relay=...&room=...&code=..."
  ```

---

## 项目结构

```text
cyber-chat/
├── apps/
│   ├── daemon/      # 本地守护进程（Ed25519 ACL、脱敏器、私聊/MCP、Codex/Claude 适配器）
│   ├── relay/       # 轻量中继服务（WS Hub、SQLite RoomStore、发言权仲裁、附件清理）
│   └── web/         # 本机 Web UI（React + Vite）
├── packages/
│   ├── core/        # 核心加密、脱敏、状态机与通用逻辑
│   └── protocol/    # 共享消息协议、邀请链接解析与类型定义
├── deploy/          # VPS Docker Compose + Caddy 自动 HTTPS 部署模板
├── docs/            # 远程联机部署指南与阶段文档
└── scripts/         # 独立客户端打包脚本 (pack-client.mjs)
```

---

## 验证与测试

```bash
pnpm typecheck
pnpm test
```

---

## 路线图（Roadmap）

- **Phase 1（MVP）**：Monorepo 架构（`protocol`、`core`、`relay`、`daemon`、`web`）、Ed25519 签名 ACL 控制、Codex（`codex app-server`）、Claude Code（`@anthropic-ai/claude-agent-sdk`）、Mock 模拟器、机主私聊 DM + `ask_owner_privately` MCP 桥接、默认只读模式 + 本地审批栏、`.env` 密钥脱敏。
- **Milestone 1（已完成 — `v0.2.0-m1`）**：流式敏感信息脱敏与强化的只读命令/路径守卫、Relay `RELAY_ACCESS_TOKEN` Bearer 鉴权与发言超时/断线清理、多 `@mention` 有序发言仲裁、DM → 群聊脱敏草稿流、停靠式审批与私密决策提示、`allowlist` ACL 界面、SQLite 持久化与原生文件夹选择器、真实 CLI 模型/思考深度检测、左右对齐气泡、多模态图片/文件附件（截图粘贴、拖拽、长文本折叠、Codex `localImage` 与 Claude 多模态视觉）、引用回复以及 `/` 斜杠命令。
- **Milestone 2A（已完成 — `v0.2.1-m2a`）**：远程团队联机就绪 —— 一键 `cyberchat://join?...` 邀请链接与 CLI `--join`、Relay 附件 TTL/配额淘汰与 `/api/health` 指标、VPS Docker Compose + Caddy HTTPS（`deploy/`）及隧道部署指南（`docs/remote-deploy.md`）、实时 Relay 连接/RTT 状态指示与重连同步恢复、零编译独立客户端打包（`pnpm pack:client`）。
- **Phase 2+（规划中）**：可选语音转文字输入（2B）、统一 **ACP Adapter**（`@agentclientprotocol/sdk`）支持 **Cursor**（`cursor-agent acp`）与 **Antigravity**（`agy acp`）、会话结算卡片、本地审计日志查看器，以及可选的房间端到端加密（E2EE）。

---

## 开源协议（License）

本项目基于 [MIT License](LICENSE) 开源。
