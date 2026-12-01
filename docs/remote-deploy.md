# 远程联机部署指南（Remote Relay & Zero-Build Onboarding）

本文档介绍如何部署公网 Relay 中继，以及如何让异地同事免编译直接加入排障房间。

---

## 方案 A：云服务器（VPS）一键部署（Docker Compose + Caddy 自动 HTTPS）

适合拥有一台公网服务器和域名的团队，提供全天候稳定 `wss://` 连接。

1. 将域名 `A` 记录解析到服务器公网 IP，确保防火墙放行 `80` 和 `443` 端口。
2. 在服务器上进入 `deploy/` 目录并创建配置：
   ```bash
   cd deploy
   cp .env.example .env
   # 编辑 .env，填写 CYBER_CHAT_DOMAIN（如 relay.example.com）与 RELAY_ACCESS_TOKEN
   ```
3. 启动服务：
   ```bash
   docker compose up -d --build
   ```
4. 验证健康状态（返回 `ok: true` 及附件存储指标）：
   ```bash
   curl https://relay.example.com/api/health
   ```
5. 环境变量说明：
   - `RELAY_ACCESS_TOKEN`：创建房间时的 Bearer 鉴权密钥（推荐开启，避免公网中继被匿名建房）。
   - `ATTACHMENT_TTL_HOURS`：附件保留时长（默认 `168` 小时 = 7 天）。
   - `ATTACHMENT_MAX_TOTAL_MB`：附件磁盘总额度上限（默认 `500` MB，超限自动按时间淘汰最旧附件）。

---

## 方案 B：零服务器临时隧道方案（Cloudflare Tunnel / Tailscale Funnel）

如果暂时没有固定云服务器，也可以直接在本机起 Relay 后用加密隧道暴露临时公网 `https://` / `wss://` 地址：

```bash
# 终端 1：本机启动 Relay（建议设上访问令牌）
RELAY_ACCESS_TOKEN=my-team-secret pnpm --filter @cyber-chat/relay start

# 终端 2：通过 Cloudflare Quick Tunnel 生成临时公网 HTTPS 地址
cloudflared tunnel --url http://127.0.0.1:8787
```

将输出的 `https://xxxx.trycloudflare.com` 作为 **Relay Server URL** 即可建房并生成一条邀请口令发给异地同事。

> 若团队已使用 Tailscale，也可运行 `tailscale funnel 8787` 获得稳定的 HTTPS/WSS 地址。

---

## 同事零编译加入方式

### 1. 打包独立客户端（由建房人或 CI 执行一次）
在仓库根目录运行：
```bash
pnpm pack:client
cd dist-client && npm pack
```
即可生成单个 `cyber-chat-0.2.0.tgz` 安装包（已内嵌 Daemon、Web UI 与核心协议包）。

### 2. 同事端启动并一键进房
同事电脑只需安装 **Node.js >= 22.12**（无需克隆完整源码，也无需安装 `pnpm`）：

```bash
# 方式 1：直接用离线安装包一条命令加入房间
npx ./cyber-chat-0.2.0.tgz --name "James" --join "cyberchat://join?relay=https%3A%2F%2Frelay.example.com&room=rm_xxx&code=ABCD-EFGH"

# 方式 2：全局安装后随时复用
npm install -g ./cyber-chat-0.2.0.tgz
cyber-chat --name "James" --join "cyberchat://join?relay=https%3A%2F%2Frelay.example.com&room=rm_xxx&code=ABCD-EFGH"
```

也可以直接运行 `cyber-chat` 打开本机页面，在 **Join** 页直接粘贴整条 `cyberchat://...` 邀请链接（或房主复制的 `CLI` 启动命令），页面会自动识别 Relay 地址与房间邀请码。
