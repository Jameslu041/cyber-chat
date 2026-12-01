import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  encodeInviteLink,
  parseInviteInput,
  type ChatAttachment,
  type DaemonToUiMessage,
  type RoomConfig,
  type UiToDaemonMessage,
} from "@cyber-chat/protocol";
import { generateIdentity } from "@cyber-chat/core";
import { startRelayServer, type RelayServerInstance } from "../../relay/src/server.js";
import { isReadOnlyShellCommand, isSensitiveFilePath } from "./adapters/types.js";
import { httpToWsRelayUrl } from "./relay-client.js";
import { startLocalDaemon, type LocalDaemonInstance } from "./local-server.js";

class LocalUiClient {
  readonly events: DaemonToUiMessage[] = [];
  private readonly waiters: Array<{
    pred: (m: DaemonToUiMessage) => boolean;
    resolve: (m: DaemonToUiMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as DaemonToUiMessage;
      this.events.push(msg);
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const w = this.waiters[i]!;
        if (w.pred(msg)) {
          clearTimeout(w.timer);
          this.waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
  }

  send(msg: UiToDaemonMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  waitFor<T extends DaemonToUiMessage["type"]>(
    type: T,
    extra?: (m: Extract<DaemonToUiMessage, { type: T }>) => boolean,
    fromIndex: number = 0,
    timeoutMs: number = 8000,
  ): Promise<Extract<DaemonToUiMessage, { type: T }>> {
    const pred = (m: DaemonToUiMessage): m is Extract<DaemonToUiMessage, { type: T }> =>
      m.type === type && (!extra || extra(m as Extract<DaemonToUiMessage, { type: T }>));

    for (let i = fromIndex; i < this.events.length; i++) {
      const ev = this.events[i]!;
      if (pred(ev)) return Promise.resolve(ev);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for UI event "${type}"`));
      }, timeoutMs);
      this.waiters.push({
        pred: pred as (m: DaemonToUiMessage) => boolean,
        resolve: resolve as (m: DaemonToUiMessage) => void,
        reject,
        timer,
      });
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function connectUi(wsUrl: string): Promise<LocalUiClient> {
  const ws = new WebSocket(wsUrl);
  const client = new LocalUiClient(ws);
  await client.waitFor("local.state.snapshot");
  return client;
}

describe("Read-only shell classifier & sensitive path guard", () => {
  it("allows safe read-only commands and blocks mutating, env-reading, or chained commands", () => {
    expect(isReadOnlyShellCommand("git status")).toBe(true);
    expect(isReadOnlyShellCommand("git diff HEAD~1")).toBe(true);
    expect(isReadOnlyShellCommand("git branch")).toBe(true);
    expect(isReadOnlyShellCommand("git branch -a")).toBe(true);
    expect(isReadOnlyShellCommand("git branch --show-current")).toBe(true);
    expect(isReadOnlyShellCommand("git branch --contains HEAD")).toBe(true);
    expect(isReadOnlyShellCommand("rg orderController src/ | head -n 20")).toBe(true);
    expect(isReadOnlyShellCommand("cat .env.example")).toBe(true);
    expect(isReadOnlyShellCommand("cat ./id_rsa.pub")).toBe(true);

    expect(isReadOnlyShellCommand("env")).toBe(false);
    expect(isReadOnlyShellCommand("env rm -rf /")).toBe(false);
    expect(isReadOnlyShellCommand("git branch -D main")).toBe(false);
    expect(isReadOnlyShellCommand("git branch new-branch")).toBe(false);
    expect(isReadOnlyShellCommand("git -c core.pager=less status")).toBe(false);
    expect(isReadOnlyShellCommand("git diff --output=/tmp/out")).toBe(false);
    expect(isReadOnlyShellCommand("cat .env")).toBe(false);
    expect(isReadOnlyShellCommand("cat .env.production")).toBe(false);
    expect(isReadOnlyShellCommand("cat ./id_rsa")).toBe(false);
    expect(isReadOnlyShellCommand("cat ~/.ssh/id_rsa")).toBe(false);
    expect(isReadOnlyShellCommand("cat /proc/self/environ")).toBe(false);
    expect(isReadOnlyShellCommand("find . -delete")).toBe(false);
    expect(isReadOnlyShellCommand("find . -fprintf /tmp/x %p")).toBe(false);
    expect(isReadOnlyShellCommand("rm -rf /tmp/foo")).toBe(false);
    expect(isReadOnlyShellCommand("git commit -m test")).toBe(false);
    expect(isReadOnlyShellCommand("echo secret > .env")).toBe(false);
    expect(isReadOnlyShellCommand("ls && touch pwn")).toBe(false);
    expect(isReadOnlyShellCommand("ls & touch pwn")).toBe(false);
    expect(isReadOnlyShellCommand("ls\nrm -rf /")).toBe(false);

    expect(isSensitiveFilePath("/app/.env")).toBe(true);
    expect(isSensitiveFilePath("/app/.env.staging")).toBe(true);
    expect(isSensitiveFilePath("/app/.env.example")).toBe(false);
    expect(isSensitiveFilePath("~/.aws/credentials")).toBe(true);
    expect(isSensitiveFilePath("~/.cyber-chat/identity.json")).toBe(true);
  });

  it("normalizes subpath relay URLs to WebSocket endpoints", () => {
    expect(httpToWsRelayUrl("http://127.0.0.1:8787")).toBe("ws://127.0.0.1:8787/ws");
    expect(httpToWsRelayUrl("https://example.com/cyber-relay")).toBe(
      "wss://example.com/cyber-relay/ws",
    );
    expect(httpToWsRelayUrl("https://example.com/cyber-relay/")).toBe(
      "wss://example.com/cyber-relay/ws",
    );
    expect(httpToWsRelayUrl("wss://example.com/cyber-relay/ws")).toBe(
      "wss://example.com/cyber-relay/ws",
    );
  });
});

describe("Multi-Daemon E2E: Relay + Alice Daemon + Bob Daemon", () => {
  let relay: RelayServerInstance | null = null;
  let aliceDaemon: LocalDaemonInstance | null = null;
  let bobDaemon: LocalDaemonInstance | null = null;
  const uis: LocalUiClient[] = [];

  afterEach(async () => {
    for (const ui of uis) ui.close();
    uis.length = 0;
    if (aliceDaemon) {
      await aliceDaemon.close();
      aliceDaemon = null;
    }
    if (bobDaemon) {
      await bobDaemon.close();
      bobDaemon = null;
    }
    if (relay) {
      await relay.close();
      relay = null;
    }
  });

  it("verifies cross-machine agent chaining, secret redaction, ACL interrupt/steer, owner-only approval, and private DM isolation", async () => {
    relay = await startRelayServer({ host: "127.0.0.1", port: 0, dbPath: ":memory:" });

    aliceDaemon = await startLocalDaemon({
      port: 0,
      defaultRelayUrl: relay.httpUrl,
      displayName: "Alice",
      identity: generateIdentity(),
      dbPath: ":memory:",
    });
    bobDaemon = await startLocalDaemon({
      port: 0,
      defaultRelayUrl: relay.httpUrl,
      displayName: "Bob",
      identity: generateIdentity(),
      dbPath: ":memory:",
    });

    const aliceUi = await connectUi(aliceDaemon.wsUrl);
    const bobUi = await connectUi(bobDaemon.wsUrl);
    uis.push(aliceUi, bobUi);

    // 1. Alice creates room; Bob joins with invite code
    aliceUi.send({
      type: "local.room.create",
      relayUrl: relay.httpUrl,
      roomName: "EU Checkout 500",
      displayName: "Alice",
      speakingMode: "mention_only",
      maxAgentOnlyTurns: 5,
    });
    const aliceSnap = await aliceUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "room.snapshot",
    );
    const roomConfig =
      aliceSnap.event.type === "room.snapshot" ? aliceSnap.event.snapshot.config : null;
    expect(roomConfig).not.toBeNull();

    bobUi.send({
      type: "local.room.join",
      relayUrl: relay.httpUrl,
      roomId: roomConfig!.roomId,
      inviteCode: roomConfig!.inviteCode,
      displayName: "Bob",
    });
    await bobUi.waitFor("local.relay.event", (m) => m.event.type === "room.snapshot");

    // 2. Both mount local Mock agents
    aliceUi.send({
      type: "local.agent.mount",
      handle: "Alice-BE",
      provider: "mock",
      workspacePath: process.cwd(),
      repoName: "billing-api",
      repoSummary: "Stripe & VAT backend",
      keywords: ["vat", "billing"],
      interruptPolicy: "owner_only",
      interruptAllowlist: [],
      safetyMode: "read_only",
      envRedactionEnabled: true,
    });
    const aliceReg = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.registered" && m.event.agent.handle === "Alice-BE",
    );
    const aliceAgentId =
      aliceReg.event.type === "agent.registered" ? aliceReg.event.agent.agentId : "";

    bobUi.send({
      type: "local.agent.mount",
      handle: "Bob-FE",
      provider: "mock",
      workspacePath: process.cwd(),
      repoName: "checkout-web",
      repoSummary: "React checkout UI",
      keywords: ["checkout", "ui"],
      interruptPolicy: "owner_only",
      interruptAllowlist: [],
      safetyMode: "read_only",
      envRedactionEnabled: true,
    });
    const bobReg = await aliceUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.registered" && m.event.agent.handle === "Bob-FE",
    );
    const bobAgentId =
      bobReg.event.type === "agent.registered" ? bobReg.event.agent.agentId : "";

    // 3. Cross-agent handoff + Streaming Secret Redaction (zero-leak on deltas)
    const bobIdxBeforeSecret = bobUi.events.length;
    bobUi.send({
      type: "local.chat.send",
      text: "@Alice-BE investigate 500 error [SIM_SECRET] [SIM_HANDOFF:@Bob-FE]",
    });

    const aliceTurnEnd = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceAgentId,
    );
    const aliceDeltas = bobUi.events
      .slice(bobIdxBeforeSecret)
      .filter(
        (m): m is Extract<DaemonToUiMessage, { type: "local.relay.event" }> =>
          m.type === "local.relay.event" &&
          m.event.type === "agent.turn.delta" &&
          m.event.agentId === aliceAgentId,
      );
    for (const d of aliceDeltas) {
      if (d.event.type === "agent.turn.delta") {
        expect(d.event.textDelta).not.toContain("sk-proj-");
        expect(d.event.textDelta).not.toContain("mocksecret");
      }
    }
    expect(aliceTurnEnd.event.type).toBe("agent.turn.end");
    if (aliceTurnEnd.event.type === "agent.turn.end") {
      expect(aliceTurnEnd.event.finalText).not.toContain("sk-proj-mocksecret");
      expect(aliceTurnEnd.event.finalText).toContain("[REDACTED:openai_key]");
      expect(aliceTurnEnd.event.totalRedactedCount).toBeGreaterThanOrEqual(1);
    }

    // Bob-FE automatically takes over via @Bob-FE handoff
    const bobTurnEnd = await aliceUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === bobAgentId,
    );
    expect(bobTurnEnd.event.type).toBe("agent.turn.end");

    // 4. Zero-trust ACL Interrupt (denied while owner_only) -> Steer (accepted when room)
    const bobIdxBeforeSlow = bobUi.events.length;
    bobUi.send({
      type: "local.chat.send",
      text: "@Alice-BE deep check [SIM_SLOW]",
    });
    await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.start" && m.event.agentId === aliceAgentId,
      bobIdxBeforeSlow,
    );

    // Bob tries to interrupt while policy is owner_only -> DENIED by Alice's daemon
    bobUi.send({
      type: "local.agent.interrupt",
      targetAgentId: aliceAgentId,
      reason: "Stop looking at redis",
    });
    const deniedResult = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.control.result" && m.event.targetAgentId === aliceAgentId,
      bobIdxBeforeSlow,
    );
    expect(
      deniedResult.event.type === "agent.control.result" && deniedResult.event.accepted,
    ).toBe(false);

    // Alice opens Interrupt ACL to "room" -> Bob steers @Alice-BE -> ACCEPTED
    aliceUi.send({
      type: "local.agent.update_policy",
      agentId: aliceAgentId,
      interruptPolicy: "room",
    });
    await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.updated" && m.event.agent.interruptPolicy === "room",
    );

    const bobIdxBeforeSteer = bobUi.events.length;
    bobUi.send({
      type: "local.agent.steer",
      targetAgentId: aliceAgentId,
      instruction: "Check EU VAT schema directly",
    });
    const steerAck = await bobUi.waitFor(
      "local.relay.event",
      (m) =>
        m.event.type === "agent.control.result" &&
        m.event.kind === "steer" &&
        m.event.accepted === true,
      bobIdxBeforeSteer,
    );
    expect(steerAck.event.type).toBe("agent.control.result");

    const steeredTurnEnd = await bobUi.waitFor(
      "local.relay.event",
      (m) =>
        m.event.type === "agent.turn.end" &&
        m.event.agentId === aliceAgentId &&
        m.event.status === "completed",
      bobIdxBeforeSteer,
    );
    if (steeredTurnEnd.event.type === "agent.turn.end") {
      expect(steeredTurnEnd.event.controlNote).toContain("Steered by Bob");
    }

    // 5. Owner-Only Tool Approval (Approve-Writes mode)
    aliceUi.send({
      type: "local.agent.update_policy",
      agentId: aliceAgentId,
      safetyMode: "approve_writes",
    });
    await aliceUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.updated" && m.event.agent.safetyMode === "approve_writes",
    );

    const aliceIdxBeforeWrite = aliceUi.events.length;
    const bobIdxBeforeWrite = bobUi.events.length;
    bobUi.send({
      type: "local.chat.send",
      text: "@Alice-BE please patch the null guard [SIM_WRITE]",
    });

    const approvalReq = await aliceUi.waitFor("local.approval.request", undefined, aliceIdxBeforeWrite);
    expect(approvalReq.request.toolName).toBe("Edit");
    // Confirm Bob NEVER received any local.approval.request
    expect(bobUi.events.some((e) => e.type === "local.approval.request")).toBe(false);

    aliceUi.send({
      type: "local.approval.resolve",
      approvalId: approvalReq.request.approvalId,
      decision: "approve",
    });
    await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceAgentId,
      bobIdxBeforeWrite,
    );

    // 6. Mid-Turn Private Owner Escalation (`ask_owner_privately`) + Standalone Private DM Isolation
    const aliceIdxBeforeEsc = aliceUi.events.length;
    const bobIdxBeforeEsc = bobUi.events.length;
    bobUi.send({
      type: "local.chat.send",
      text: "@Alice-BE check staging vat behavior [SIM_ASK_OWNER]",
    });

    const escalation = await aliceUi.waitFor(
      "local.dm.escalation.request",
      undefined,
      aliceIdxBeforeEsc,
    );
    expect(escalation.request.question).toContain("LEGACY_VAT_BYPASS");

    // Bob sees ONLY waiting_input status, NEVER the private escalation question
    await bobUi.waitFor(
      "local.relay.event",
      (m) =>
        m.event.type === "agent.status" &&
        m.event.agentId === aliceAgentId &&
        m.event.status === "waiting_input",
      bobIdxBeforeEsc,
    );
    const bobSerialized = JSON.stringify(bobUi.events.slice(bobIdxBeforeEsc));
    expect(bobSerialized).not.toContain("LEGACY_VAT_BYPASS");

    aliceUi.send({
      type: "local.dm.escalation.reply",
      escalationId: escalation.request.escalationId,
      agentId: aliceAgentId,
      replyText: "Keep internal flag private, report only schema fix",
    });

    // Verify agent status transitions away from waiting_input back to thinking before turn.end
    await bobUi.waitFor(
      "local.relay.event",
      (m) =>
        m.event.type === "agent.status" &&
        m.event.agentId === aliceAgentId &&
        m.event.status === "thinking",
      bobIdxBeforeEsc,
    );

    const escTurnEnd = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceAgentId,
      bobIdxBeforeEsc,
    );
    expect(escTurnEnd.event.type).toBe("agent.turn.end");
    if (escTurnEnd.event.type === "agent.turn.end") {
      expect(escTurnEnd.event.finalText).toContain("Keep internal flag private");
    }

    // Standalone 1:1 Private DM between Alice and @Alice-BE stays strictly local,
    // and defers concurrent room @mentions until the DM completes
    const bobCountBeforeDm = bobUi.events.length;
    const aliceIdxBeforeConcurrentDm = aliceUi.events.length;
    aliceUi.send({
      type: "local.dm.send",
      agentId: aliceAgentId,
      text: "Private check [SIM_SLOW]: don't mention our Q4 migration plan",
    });
    await aliceUi.waitFor("local.dm.message", undefined, aliceIdxBeforeConcurrentDm);
    bobUi.send({
      type: "local.chat.send",
      text: "@Alice-BE quick room ping while DM active",
    });
    const dmEnd = await aliceUi.waitFor("local.dm.turn.end", undefined, aliceIdxBeforeConcurrentDm);
    expect(dmEnd.finalText).toContain("Private DM from @Alice-BE");
    const deferredTurnStart = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.start" && m.event.agentId === aliceAgentId,
      bobCountBeforeDm,
    );
    expect(deferredTurnStart.event.type).toBe("agent.turn.start");
    await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceAgentId,
      bobCountBeforeDm,
    );
    const bobAfterDmSerialized = JSON.stringify(bobUi.events.slice(bobCountBeforeDm));
    expect(bobAfterDmSerialized).not.toContain("Q4 migration plan");
    expect(bobAfterDmSerialized).not.toContain("Private DM from @Alice-BE");
    const dmEndIdx = aliceUi.events.findIndex(
      (e, idx) => idx >= aliceIdxBeforeConcurrentDm && e.type === "local.dm.turn.end",
    );
    const roomStartIdx = aliceUi.events.findIndex(
      (e, idx) =>
        idx >= aliceIdxBeforeConcurrentDm &&
        e.type === "local.relay.event" &&
        e.event.type === "agent.turn.start" &&
        e.event.agentId === aliceAgentId,
    );
    expect(dmEndIdx).toBeGreaterThan(-1);
    expect(roomStartIdx).toBeGreaterThan(dmEndIdx);

    // 7. Unmounting an agent cleans up pending approval cleanly
    const aliceIdxBeforeUnmount = aliceUi.events.length;
    const bobIdxBeforeUnmount = bobUi.events.length;
    bobUi.send({
      type: "local.chat.send",
      text: "@Alice-BE trigger approval before unmount [SIM_WRITE]",
    });
    const pendingApr = await aliceUi.waitFor(
      "local.approval.request",
      undefined,
      aliceIdxBeforeUnmount,
    );
    aliceUi.send({ type: "local.agent.unmount", agentId: aliceAgentId });
    const resolvedApr = await aliceUi.waitFor(
      "local.approval.resolved",
      (m) => m.approvalId === pendingApr.request.approvalId,
      aliceIdxBeforeUnmount,
    );
    expect(resolvedApr.decision).toBe("deny");
    await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.unregistered" && m.event.agentId === aliceAgentId,
      bobIdxBeforeUnmount,
    );
  });

  it("supports Relay accessToken end-to-end when creating rooms", async () => {
    relay = await startRelayServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      accessToken: "team-secret-token",
    });
    aliceDaemon = await startLocalDaemon({
      port: 0,
      defaultRelayUrl: relay.httpUrl,
      displayName: "Alice",
      identity: generateIdentity(),
      dbPath: ":memory:",
    });

    const aliceUi = await connectUi(aliceDaemon.wsUrl);
    uis.push(aliceUi);

    aliceUi.send({
      type: "local.room.create",
      relayUrl: relay.httpUrl,
      roomName: "Protected Room",
      displayName: "Alice",
      speakingMode: "mention_only",
      maxAgentOnlyTurns: 5,
    });
    const errToast = await aliceUi.waitFor("local.toast", (t) => t.level === "error");
    expect(errToast.message).toContain("Unauthorized");

    aliceUi.send({
      type: "local.room.create",
      relayUrl: relay.httpUrl,
      relayAccessToken: "team-secret-token",
      roomName: "Protected Room",
      displayName: "Alice",
      speakingMode: "mention_only",
      maxAgentOnlyTurns: 5,
    });
    const snap = await aliceUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "room.snapshot",
    );
    expect(snap.event.type).toBe("room.snapshot");
  });

  it("supports DM tool activity, DM interrupt, local redaction preview, draft summarization, and sourced group publishing", async () => {
    relay = await startRelayServer({ host: "127.0.0.1", port: 0, dbPath: ":memory:" });
    aliceDaemon = await startLocalDaemon({
      port: 0,
      defaultRelayUrl: relay.httpUrl,
      displayName: "Alice",
      identity: generateIdentity(),
      dbPath: ":memory:",
    });
    bobDaemon = await startLocalDaemon({
      port: 0,
      defaultRelayUrl: relay.httpUrl,
      displayName: "Bob",
      identity: generateIdentity(),
      dbPath: ":memory:",
    });

    const aliceUi = await connectUi(aliceDaemon.wsUrl);
    const bobUi = await connectUi(bobDaemon.wsUrl);
    uis.push(aliceUi, bobUi);

    aliceUi.send({
      type: "local.room.create",
      relayUrl: relay.httpUrl,
      roomName: "Draft Room",
      displayName: "Alice",
      speakingMode: "mention_only",
      maxAgentOnlyTurns: 5,
    });
    const snap = await aliceUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "room.snapshot",
    );
    const cfg = snap.event.type === "room.snapshot" ? snap.event.snapshot.config : null;
    expect(cfg).not.toBeNull();

    bobUi.send({
      type: "local.room.join",
      relayUrl: relay.httpUrl,
      roomId: cfg!.roomId,
      inviteCode: cfg!.inviteCode,
      displayName: "Bob",
    });
    await bobUi.waitFor("local.relay.event", (m) => m.event.type === "room.snapshot");

    aliceUi.send({
      type: "local.agent.mount",
      handle: "Alice-BE",
      provider: "mock",
      workspacePath: process.cwd(),
      repoName: "billing-api",
      repoSummary: "Billing",
      keywords: ["billing"],
      interruptPolicy: "owner_only",
      interruptAllowlist: [],
      safetyMode: "read_only",
      envRedactionEnabled: true,
    });
    const agUpdated = await aliceUi.waitFor(
      "local.agents.updated",
      (m) => m.mountedAgents.length === 1,
    );
    const aliceAgentId = agUpdated.mountedAgents[0]!.agentId;
    await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.registered" && m.event.agent.agentId === aliceAgentId,
    );

    // 1. DM emits start, local tool activity, and persisted steps + status on end (zero Relay leak)
    const bobEventsBeforeDm = bobUi.events.length;
    const aliceIdx1 = aliceUi.events.length;
    aliceUi.send({
      type: "local.dm.send",
      agentId: aliceAgentId,
      text: "Check orderController privately",
    });
    const dmStart = await aliceUi.waitFor("local.dm.turn.start", undefined, aliceIdx1);
    const dmAct = await aliceUi.waitFor(
      "local.dm.activity",
      (m) => m.messageId === dmStart.messageId && m.step.status === "done",
      aliceIdx1,
    );
    expect(dmAct.step.toolName).toBe("Grep");
    const dmEnd = await aliceUi.waitFor(
      "local.dm.turn.end",
      (m) => m.messageId === dmStart.messageId,
      aliceIdx1,
    );
    expect(dmEnd.status).toBe("completed");
    expect(dmEnd.steps?.length).toBeGreaterThanOrEqual(1);

    aliceUi.send({ type: "local.dm.history.request", agentId: aliceAgentId });
    const history = await aliceUi.waitFor("local.dm.history", undefined, aliceIdx1);
    const savedAgentMsg = history.messages.find((m) => m.id === dmStart.messageId);
    expect(savedAgentMsg?.status).toBe("completed");
    expect(savedAgentMsg?.steps?.length).toBeGreaterThanOrEqual(1);

    // 2. DM interrupt stops a slow DM turn cleanly
    const aliceIdx2 = aliceUi.events.length;
    aliceUi.send({
      type: "local.dm.send",
      agentId: aliceAgentId,
      text: "Slow private scan [SIM_SLOW]",
    });
    const slowStart = await aliceUi.waitFor("local.dm.turn.start", undefined, aliceIdx2);
    await aliceUi.waitFor(
      "local.dm.activity",
      (m) => m.messageId === slowStart.messageId,
      aliceIdx2,
    );
    aliceUi.send({ type: "local.dm.interrupt", agentId: aliceAgentId });
    const slowEnd = await aliceUi.waitFor(
      "local.dm.turn.end",
      (m) => m.messageId === slowStart.messageId,
      aliceIdx2,
    );
    expect(slowEnd.status).toBe("interrupted");

    // 3. Local redaction preview & draft summarization stay strictly local
    const aliceIdx3 = aliceUi.events.length;
    aliceUi.send({
      type: "local.redaction.preview",
      requestId: "prv_test_1",
      agentId: aliceAgentId,
      text: "Ping @Bob-FE — key sk-proj-mocksecret1234567890abcdef123456 leaked in logs",
    });
    const preview = await aliceUi.waitFor(
      "local.redaction.preview.result",
      (m) => m.requestId === "prv_test_1",
      aliceIdx3,
    );
    expect(preview.redactedCount).toBeGreaterThanOrEqual(1);
    expect(preview.categories).toContain("openai_key");
    expect(preview.mentions).toEqual(["Bob-FE"]);
    expect(preview.redactedText).toContain("[REDACTED:openai_key]");
    expect(preview.redactedText).not.toContain("mocksecret");

    aliceUi.send({
      type: "local.dm.summarize_for_group",
      requestId: "sum_test_1",
      agentId: aliceAgentId,
      sourceText:
        "Root cause in vat.ts:42\nIgnore internal secret sk-proj-mocksecret1234567890abcdef123456",
    });
    const sumRes = await aliceUi.waitFor(
      "local.dm.summarize.result",
      (m) => m.requestId === "sum_test_1",
      aliceIdx3,
    );
    expect(sumRes.ok).toBe(true);
    expect(sumRes.summaryText).toContain("Group Summary from @Alice-BE");
    expect(sumRes.summaryText).not.toContain("mocksecret");

    // Bob saw ZERO Relay events from all DM, interrupt, preview, and summarize steps
    expect(bobUi.events.length).toBe(bobEventsBeforeDm);

    // 4. Publishing vetted draft (both via local.dm.publish_to_room and local.chat.send with sourceDmAgentHandle)
    const bobIdxBeforePublish = bobUi.events.length;
    aliceUi.send({
      type: "local.dm.publish_to_room",
      agentId: aliceAgentId,
      text: `${sumRes.summaryText}\nDebug token: sk-proj-mocksecret1234567890abcdef123456`,
    });
    const pubMsg = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "chat.message",
      bobIdxBeforePublish,
    );
    if (pubMsg.event.type === "chat.message") {
      expect(pubMsg.event.message.sourceDmAgentHandle).toBe("Alice-BE");
      expect(pubMsg.event.message.redactedCount).toBeGreaterThanOrEqual(1);
      expect(pubMsg.event.message.text).not.toContain("mocksecret");
    }

    const bobIdxBeforeMoved = bobUi.events.length;
    aliceUi.send({
      type: "local.chat.send",
      text: "Edited in composer from DM draft",
      sourceDmAgentHandle: "Alice-BE",
    });
    const movedMsg = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "chat.message",
      bobIdxBeforeMoved,
    );
    if (movedMsg.event.type === "chat.message") {
      expect(movedMsg.event.message.sourceDmAgentHandle).toBe("Alice-BE");
      expect(movedMsg.event.message.text).toBe("Edited in composer from DM draft");
    }
  });

  it("persists presets/recent rooms/displayName across restart, lists local directories, and enforces ACL allowlist", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cyber-chat-m13-"));
    try {
      const dbPath = path.join(tmpRoot, "alice-local.db");
      const reposDir = path.join(tmpRoot, "projects");
      const normalDir = path.join(reposDir, "docs-only");
      const gitRepoDir = path.join(reposDir, "billing-repo");
      fs.mkdirSync(normalDir, { recursive: true });
      fs.mkdirSync(path.join(gitRepoDir, ".git"), { recursive: true });

      relay = await startRelayServer({ host: "127.0.0.1", port: 0, dbPath: ":memory:" });
      const aliceIdentity = generateIdentity();
      const bobIdentity = generateIdentity();

      aliceDaemon = await startLocalDaemon({
        port: 0,
        defaultRelayUrl: relay.httpUrl,
        identity: aliceIdentity,
        dbPath,
      });

      const aliceUi1 = await connectUi(aliceDaemon.wsUrl);
      uis.push(aliceUi1);

      // 1. Directory browser detects git repo vs normal directory and parentPath
      aliceUi1.send({
        type: "local.fs.list_dirs",
        requestId: "dir_req_1",
        targetPath: reposDir,
      });
      const dirRes = await aliceUi1.waitFor(
        "local.fs.list_dirs.result",
        (m) => m.requestId === "dir_req_1",
      );
      expect(dirRes.currentPath).toBe(reposDir);
      expect(dirRes.parentPath).toBe(tmpRoot);
      expect(dirRes.suggestedRepoName).toBe("projects");
      expect(dirRes.entries).toEqual([
        { name: "billing-repo", path: gitRepoDir, isGitRepo: true },
        { name: "docs-only", path: normalDir, isGitRepo: false },
      ]);

      // 2. Mount agent, create room, update policy to allowlist -> persisted in SQLite
      aliceUi1.send({
        type: "local.room.create",
        relayUrl: relay.httpUrl,
        roomName: "Persistent Room",
        displayName: "AlicePersisted",
        speakingMode: "mention_only",
        maxAgentOnlyTurns: 5,
      });
      const roomSnap = await aliceUi1.waitFor(
        "local.relay.event",
        (m) => m.event.type === "room.snapshot",
      );
      const roomId =
        roomSnap.event.type === "room.snapshot" ? roomSnap.event.snapshot.config.roomId : "";

      aliceUi1.send({
        type: "local.agent.mount",
        handle: "Alice-Saved",
        provider: "mock",
        workspacePath: gitRepoDir,
        repoName: "billing-repo",
        repoSummary: "Billing",
        keywords: ["billing"],
        interruptPolicy: "owner_only",
        interruptAllowlist: [],
        safetyMode: "read_only",
        envRedactionEnabled: true,
      });
      const mountedEvt = await aliceUi1.waitFor(
        "local.agents.updated",
        (m) => m.mountedAgents.length === 1,
      );
      const savedAgentId = mountedEvt.mountedAgents[0]!.agentId;

      aliceUi1.send({
        type: "local.agent.update_policy",
        agentId: savedAgentId,
        interruptPolicy: "allowlist",
        interruptAllowlist: [bobIdentity.memberId],
      });
      const updatedPresets = await aliceUi1.waitFor(
        "local.presets.updated",
        (m) => m.savedPresets[0]?.interruptPolicy === "allowlist",
      );
      expect(updatedPresets.savedPresets[0]?.interruptAllowlist).toEqual([bobIdentity.memberId]);

      // Restart Alice's daemon on the same SQLite DB without passing displayName
      aliceUi1.close();
      await aliceDaemon.close();
      aliceDaemon = await startLocalDaemon({
        port: 0,
        defaultRelayUrl: relay.httpUrl,
        identity: aliceIdentity,
        dbPath,
      });
      const aliceUi2 = await connectUi(aliceDaemon.wsUrl);
      uis.push(aliceUi2);

      const snapshot2 = aliceUi2.events[0];
      expect(snapshot2?.type).toBe("local.state.snapshot");
      if (snapshot2?.type === "local.state.snapshot") {
        expect(snapshot2.displayName).toBe("AlicePersisted");
        expect(snapshot2.recentRooms.some((r) => r.roomId === roomId)).toBe(true);
        expect(snapshot2.savedPresets.length).toBe(1);
        expect(snapshot2.savedPresets[0]?.handle).toBe("Alice-Saved");
        expect(snapshot2.savedPresets[0]?.interruptPolicy).toBe("allowlist");
        expect(snapshot2.savedPresets[0]?.interruptAllowlist).toEqual([bobIdentity.memberId]);

        // Test preset and recent room deletion
        aliceUi2.send({
          type: "local.preset.delete",
          presetId: snapshot2.savedPresets[0]!.presetId,
        });
        const afterPresetDel = await aliceUi2.waitFor("local.presets.updated");
        expect(afterPresetDel.savedPresets).toHaveLength(0);

        aliceUi2.send({ type: "local.recent_room.delete", roomId });
        const afterRoomDel = await aliceUi2.waitFor("local.recent_rooms.updated");
        expect(afterRoomDel.recentRooms).toHaveLength(0);
      }

      // 3. ACL allowlist enforcement E2E: Bob allowed -> steer succeeds; removed -> interrupt denied
      bobDaemon = await startLocalDaemon({
        port: 0,
        defaultRelayUrl: relay.httpUrl,
        displayName: "Bob",
        identity: bobIdentity,
        dbPath: ":memory:",
      });
      const bobUi = await connectUi(bobDaemon.wsUrl);
      uis.push(bobUi);

      aliceUi2.send({
        type: "local.room.create",
        relayUrl: relay.httpUrl,
        roomName: "Allowlist Room",
        displayName: "AlicePersisted",
        speakingMode: "mention_only",
        maxAgentOnlyTurns: 5,
      });
      const snap2 = await aliceUi2.waitFor(
        "local.relay.event",
        (m) => m.event.type === "room.snapshot",
      );
      const cfg2 = snap2.event.type === "room.snapshot" ? snap2.event.snapshot.config : null;
      bobUi.send({
        type: "local.room.join",
        relayUrl: relay.httpUrl,
        roomId: cfg2!.roomId,
        inviteCode: cfg2!.inviteCode,
        displayName: "Bob",
      });
      await bobUi.waitFor("local.relay.event", (m) => m.event.type === "room.snapshot");

      aliceUi2.send({
        type: "local.agent.mount",
        handle: "Alice-ACL",
        provider: "mock",
        workspacePath: gitRepoDir,
        repoName: "billing-repo",
        repoSummary: "Billing",
        keywords: ["billing"],
        interruptPolicy: "allowlist",
        interruptAllowlist: [bobIdentity.memberId],
        safetyMode: "read_only",
        envRedactionEnabled: true,
      });
      const aclReg = await bobUi.waitFor(
        "local.relay.event",
        (m) => m.event.type === "agent.registered" && m.event.agent.handle === "Alice-ACL",
      );
      const aclAgentId =
        aclReg.event.type === "agent.registered" ? aclReg.event.agent.agentId : "";

      const bobIdxSlow = bobUi.events.length;
      bobUi.send({ type: "local.chat.send", text: "@Alice-ACL check [SIM_SLOW]" });
      await bobUi.waitFor(
        "local.relay.event",
        (m) => m.event.type === "agent.turn.start" && m.event.agentId === aclAgentId,
        bobIdxSlow,
      );

      bobUi.send({
        type: "local.agent.steer",
        targetAgentId: aclAgentId,
        instruction: "Focus on vat.ts",
      });
      const allowRes = await bobUi.waitFor(
        "local.relay.event",
        (m) =>
          m.event.type === "agent.control.result" &&
          m.event.targetAgentId === aclAgentId &&
          m.event.kind === "steer",
        bobIdxSlow,
      );
      expect(
        allowRes.event.type === "agent.control.result" && allowRes.event.accepted,
      ).toBe(true);
      await bobUi.waitFor(
        "local.relay.event",
        (m) =>
          m.event.type === "agent.turn.end" &&
          m.event.agentId === aclAgentId &&
          m.event.status === "completed",
        bobIdxSlow,
      );

      // Remove Bob from allowlist -> interrupt must be denied
      aliceUi2.send({
        type: "local.agent.update_policy",
        agentId: aclAgentId,
        interruptPolicy: "allowlist",
        interruptAllowlist: [],
      });
      await bobUi.waitFor(
        "local.relay.event",
        (m) =>
          m.event.type === "agent.updated" &&
          m.event.agent.agentId === aclAgentId &&
          m.event.agent.interruptAllowlist.length === 0,
      );

      const bobIdxDeny = bobUi.events.length;
      bobUi.send({ type: "local.chat.send", text: "@Alice-ACL second check [SIM_SLOW]" });
      await bobUi.waitFor(
        "local.relay.event",
        (m) => m.event.type === "agent.turn.start" && m.event.agentId === aclAgentId,
        bobIdxDeny,
      );
      bobUi.send({
        type: "local.agent.interrupt",
        targetAgentId: aclAgentId,
        reason: "Stop",
      });
      const denyRes = await bobUi.waitFor(
        "local.relay.event",
        (m) =>
          m.event.type === "agent.control.result" &&
          m.event.targetAgentId === aclAgentId &&
          m.event.kind === "interrupt",
        bobIdxDeny,
      );
      expect(
        denyRes.event.type === "agent.control.result" && denyRes.event.accepted,
      ).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("propagates vendor/model/effort metadata, validates non-mock workspacePath, and supports peer-to-owner escalation handoff", async () => {
    relay = await startRelayServer({ host: "127.0.0.1", port: 0, dbPath: ":memory:" });
    aliceDaemon = await startLocalDaemon({
      port: 0,
      defaultRelayUrl: relay.httpUrl,
      displayName: "Alice",
      identity: generateIdentity(),
      dbPath: ":memory:",
    });
    bobDaemon = await startLocalDaemon({
      port: 0,
      defaultRelayUrl: relay.httpUrl,
      displayName: "Bob",
      identity: generateIdentity(),
      dbPath: ":memory:",
    });

    const aliceUi = await connectUi(aliceDaemon.wsUrl);
    const bobUi = await connectUi(bobDaemon.wsUrl);
    uis.push(aliceUi, bobUi);

    aliceUi.send({
      type: "local.room.create",
      relayUrl: relay.httpUrl,
      roomName: "Model & Escalation Room",
      displayName: "Alice",
      speakingMode: "mention_only",
      maxAgentOnlyTurns: 5,
    });
    const snap = await aliceUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "room.snapshot",
    );
    const cfg = snap.event.type === "room.snapshot" ? snap.event.snapshot.config : null;
    bobUi.send({
      type: "local.room.join",
      relayUrl: relay.httpUrl,
      roomId: cfg!.roomId,
      inviteCode: cfg!.inviteCode,
      displayName: "Bob",
    });
    await bobUi.waitFor("local.relay.event", (m) => m.event.type === "room.snapshot");

    // 1. Non-mock provider with non-existent workspacePath is rejected with error toast
    const aliceIdxInvalid = aliceUi.events.length;
    aliceUi.send({
      type: "local.agent.mount",
      handle: "BadPath-Codex",
      provider: "codex",
      workspacePath: "/nonexistent/cyber-chat-path-does-not-exist",
      repoName: "bad",
      repoSummary: "",
      keywords: [],
      interruptPolicy: "owner_only",
      interruptAllowlist: [],
      safetyMode: "read_only",
      envRedactionEnabled: true,
    });
    const badPathToast = await aliceUi.waitFor(
      "local.toast",
      (t) => t.level === "error",
      aliceIdxInvalid,
    );
    expect(badPathToast.message).toContain("Workspace directory does not exist");

    // 2. Mounting with model & reasoningEffort propagates across local preset, Relay agent.registered, and agent.turn.start
    const aliceIdxMount = aliceUi.events.length;
    aliceUi.send({
      type: "local.agent.mount",
      handle: "Alice-BE",
      provider: "mock",
      model: "mock-custom-pro",
      reasoningEffort: "high",
      workspacePath: process.cwd(),
      repoName: "billing-api",
      repoSummary: "Billing",
      keywords: ["billing"],
      interruptPolicy: "owner_only",
      interruptAllowlist: [],
      safetyMode: "read_only",
      envRedactionEnabled: true,
    });
    const aliceUpdated = await aliceUi.waitFor(
      "local.agents.updated",
      (m) => m.mountedAgents.some((a) => a.handle === "Alice-BE"),
      aliceIdxMount,
    );
    const aliceMeta = aliceUpdated.mountedAgents.find((a) => a.handle === "Alice-BE")!;
    expect(aliceMeta.vendor).toBe("Built-in");
    expect(aliceMeta.model).toBe("mock-custom-pro");
    expect(aliceMeta.reasoningEffort).toBe("high");

    const presetsEvt = await aliceUi.waitFor("local.presets.updated", undefined, aliceIdxMount);
    expect(presetsEvt.savedPresets[0]?.model).toBe("mock-custom-pro");
    expect(presetsEvt.savedPresets[0]?.reasoningEffort).toBe("high");

    const aliceReg = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.registered" && m.event.agent.handle === "Alice-BE",
    );
    if (aliceReg.event.type === "agent.registered") {
      expect(aliceReg.event.agent.vendor).toBe("Built-in");
      expect(aliceReg.event.agent.model).toBe("mock-custom-pro");
      expect(aliceReg.event.agent.reasoningEffort).toBe("high");
    }

    bobUi.send({
      type: "local.agent.mount",
      handle: "Bob-FE",
      provider: "mock",
      model: "mock-sim-v1",
      reasoningEffort: "low",
      workspacePath: process.cwd(),
      repoName: "checkout-web",
      repoSummary: "UI",
      keywords: ["ui"],
      interruptPolicy: "owner_only",
      interruptAllowlist: [],
      safetyMode: "read_only",
      envRedactionEnabled: true,
    });
    await aliceUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.registered" && m.event.agent.handle === "Bob-FE",
    );

    // 3. Cross-agent escalation handoff: @Bob-FE -> @Alice-BE -> Alice Private DM -> room reply
    const aliceIdxHandoff = aliceUi.events.length;
    const bobIdxHandoff = bobUi.events.length;
    bobUi.send({
      type: "local.chat.send",
      text: "@Bob-FE investigate checkout [SIM_HANDOFF:@Alice-BE:ASK_OWNER]",
    });

    const aliceTurnStart = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.start" && m.event.agentId === aliceMeta.agentId,
      bobIdxHandoff,
    );
    if (aliceTurnStart.event.type === "agent.turn.start") {
      expect(aliceTurnStart.event.vendor).toBe("Built-in");
      expect(aliceTurnStart.event.model).toBe("mock-custom-pro");
      expect(aliceTurnStart.event.reasoningEffort).toBe("high");
    }

    const escalation = await aliceUi.waitFor(
      "local.dm.escalation.request",
      (e) => e.request.agentId === aliceMeta.agentId,
      aliceIdxHandoff,
    );
    expect(escalation.request.question).toContain("LEGACY_VAT_BYPASS");

    // Bob sees ONLY waiting_input status, NEVER the private escalation question
    await bobUi.waitFor(
      "local.relay.event",
      (m) =>
        m.event.type === "agent.status" &&
        m.event.agentId === aliceMeta.agentId &&
        m.event.status === "waiting_input",
      bobIdxHandoff,
    );
    expect(JSON.stringify(bobUi.events.slice(bobIdxHandoff))).not.toContain("LEGACY_VAT_BYPASS");

    aliceUi.send({
      type: "local.dm.escalation.reply",
      escalationId: escalation.request.escalationId,
      agentId: aliceMeta.agentId,
      replyText: "Share schema mismatch only",
    });

    const aliceEnd = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceMeta.agentId,
      bobIdxHandoff,
    );
    if (aliceEnd.event.type === "agent.turn.end") {
      expect(aliceEnd.event.finalText).toContain("Share schema mismatch only");
    }

    // 4. Multi-@mention order: Alice-BE joined first, Bob-FE joined second; message mentions @Bob-FE first then @Alice-BE -> Bob-FE starts first
    const bobIdxOrder = bobUi.events.length;
    bobUi.send({
      type: "local.chat.send",
      text: "@Bob-FE please start, then @Alice-BE follow up",
    });

    const firstStart = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.start",
      bobIdxOrder,
    );
    expect(firstStart.event.type).toBe("agent.turn.start");
    if (firstStart.event.type === "agent.turn.start") {
      expect(firstStart.event.agentHandle).toBe("Bob-FE");
    }

    await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.status === "completed",
      bobIdxOrder,
    );
    const secondStart = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.start" && m.event.agentHandle === "Alice-BE",
      bobIdxOrder,
    );
    expect(secondStart.event.type).toBe("agent.turn.start");
    await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceMeta.agentId,
      bobIdxOrder,
    );

    // 5. Attachments: room image + redacted .log file (with .env rejection), cross-daemon download, multimodal agent inspection, replyTo, and strictly local DM attachments
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    // Sensitive .env blocked from group room upload
    const envBlockRes = await fetch(
      `${bobDaemon.httpUrl}/api/local/attachments?scope=room&token=${bobDaemon.sessionToken}`,
      {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "x-file-name": encodeURIComponent(".env.production"),
        },
        body: "API_KEY=secret",
      },
    );
    expect(envBlockRes.status).toBe(400);

    const imgUpRes = await fetch(
      `${bobDaemon.httpUrl}/api/local/attachments?scope=room&token=${bobDaemon.sessionToken}`,
      {
        method: "POST",
        headers: {
          "content-type": "image/png",
          "x-file-name": encodeURIComponent("stacktrace.png"),
        },
        body: pngBytes,
      },
    );
    expect(imgUpRes.status).toBe(201);
    const { attachment: imgAtt } = (await imgUpRes.json()) as { attachment: ChatAttachment };
    expect(imgAtt.kind).toBe("image");

    const logUpRes = await fetch(
      `${bobDaemon.httpUrl}/api/local/attachments?scope=room&token=${bobDaemon.sessionToken}`,
      {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "x-file-name": encodeURIComponent("server.log"),
        },
        body: "ERROR 500 at checkout\nAuthorization: Bearer sk-proj-mocksecret1234567890abcdef123456",
      },
    );
    expect(logUpRes.status).toBe(201);
    const { attachment: logAtt } = (await logUpRes.json()) as { attachment: ChatAttachment };
    expect(logAtt.kind).toBe("text");
    expect(logAtt.redactedCount).toBeGreaterThanOrEqual(1);
    expect(logAtt.textPreview).toContain("[REDACTED:");
    expect(logAtt.textPreview).not.toContain("mocksecret");

    const bobIdxAtt = bobUi.events.length;
    bobUi.send({
      type: "local.chat.send",
      text: "@Alice-BE inspect the screenshot and server.log",
      attachments: [imgAtt, logAtt],
      replyTo: {
        targetKind: "message",
        targetId: "msg_ref_1",
        authorName: "Alice",
        excerpt: "Previous context",
      },
    });

    const aliceAttTurnEnd = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceMeta.agentId,
      bobIdxAtt,
    );
    if (aliceAttTurnEnd.event.type === "agent.turn.end") {
      expect(aliceAttTurnEnd.event.finalText).toContain("Inspected 1 attached image(s): stacktrace.png");
    }

    // Alice's local daemon proxy transparently downloads Bob's room attachment from Relay
    const aliceDlRes = await fetch(
      `${aliceDaemon.httpUrl}/api/local/attachments/${imgAtt.id}?scope=room&token=${aliceDaemon.sessionToken}`,
    );
    expect(aliceDlRes.status).toBe(200);
    expect(Buffer.from(await aliceDlRes.arrayBuffer())).toEqual(pngBytes);

    // Private DM attachment stays strictly on Alice's laptop (zero Relay events)
    const bobEventsBeforeDmAtt = bobUi.events.length;
    const aliceIdxDmAtt = aliceUi.events.length;
    const dmImgRes = await fetch(
      `${aliceDaemon.httpUrl}/api/local/attachments?scope=dm&token=${aliceDaemon.sessionToken}`,
      {
        method: "POST",
        headers: {
          "content-type": "image/png",
          "x-file-name": encodeURIComponent("private-diagram.png"),
        },
        body: pngBytes,
      },
    );
    expect(dmImgRes.status).toBe(201);
    const { attachment: dmImgAtt } = (await dmImgRes.json()) as { attachment: ChatAttachment };
    expect(dmImgAtt.scope).toBe("dm");

    aliceUi.send({
      type: "local.dm.send",
      agentId: aliceMeta.agentId,
      text: "",
      attachments: [dmImgAtt],
    });
    const dmAttEnd = await aliceUi.waitFor("local.dm.turn.end", undefined, aliceIdxDmAtt);
    expect(dmAttEnd.finalText).toContain("Inspected 1 attached image(s): private-diagram.png");
    expect(bobUi.events.length).toBe(bobEventsBeforeDmAtt);
  });

  it("auto-joins via one-string invite link, tracks RTT latency, guards offline sends, and resyncs missed messages + mounted agents on reconnect", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyber-chat-reconnect-"));
    try {
      const relayDbPath = path.join(tmpDir, "relay.db");
      relay = await startRelayServer({ host: "127.0.0.1", port: 0, dbPath: relayDbPath });
      const relayPort = relay.port;

      aliceDaemon = await startLocalDaemon({
        port: 0,
        defaultRelayUrl: relay.httpUrl,
        displayName: "Alice",
        identity: generateIdentity(),
        dbPath: ":memory:",
      });
      const aliceUi = await connectUi(aliceDaemon.wsUrl);
      uis.push(aliceUi);

      aliceUi.send({
        type: "local.room.create",
        relayUrl: relay.httpUrl,
        roomName: "Remote Recovery Room",
        displayName: "Alice",
        speakingMode: "mention_only",
        maxAgentOnlyTurns: 5,
      });
      const aliceSnap = await aliceUi.waitFor(
        "local.relay.event",
        (m) => m.event.type === "room.snapshot",
      );
      const roomCfg: RoomConfig =
        aliceSnap.event.type === "room.snapshot"
          ? aliceSnap.event.snapshot.config
          : (() => {
              throw new Error("Missing room snapshot");
            })();

      // Encode one-string invite link and parse it as remote teammate Bob would via --join
      const inviteLink = encodeInviteLink({
        relayUrl: relay.httpUrl,
        roomId: roomCfg.roomId,
        inviteCode: roomCfg.inviteCode,
      });
      const parsed = parseInviteInput(inviteLink);
      expect(parsed?.relayUrl).toBe(relay.httpUrl);

      bobDaemon = await startLocalDaemon({
        port: 0,
        defaultRelayUrl: relay.httpUrl,
        displayName: "Bob",
        identity: generateIdentity(),
        dbPath: ":memory:",
        autoJoin: {
          relayUrl: parsed!.relayUrl!,
          roomId: parsed!.roomId,
          inviteCode: parsed!.inviteCode,
        },
      });
      const bobUi = await connectUi(bobDaemon.wsUrl);
      uis.push(bobUi);

      await bobUi.waitFor("local.relay.event", (m) => m.event.type === "room.snapshot");
      const rttEvt = await bobUi.waitFor(
        "local.relay.status",
        (m) => m.relayStatus === "connected" && typeof m.relayLatencyMs === "number",
      );
      expect(rttEvt.relayLatencyMs).toBeGreaterThanOrEqual(0);

      // Bob mounts an agent
      bobUi.send({
        type: "local.agent.mount",
        handle: "Bob-Remote",
        provider: "mock",
        workspacePath: process.cwd(),
        repoName: "remote-ui",
        repoSummary: "Remote UI",
        keywords: ["ui"],
        interruptPolicy: "owner_only",
        interruptAllowlist: [],
        safetyMode: "read_only",
        envRedactionEnabled: true,
      });
      await aliceUi.waitFor(
        "local.relay.event",
        (m) => m.event.type === "agent.registered" && m.event.agent.handle === "Bob-Remote",
      );

      // Simulate Relay outage: shut down Relay -> both transition offline
      const bobIdxOffline = bobUi.events.length;
      const aliceIdxOffline = aliceUi.events.length;
      await relay.close();
      relay = null;

      await bobUi.waitFor(
        "local.relay.status",
        (m) => m.relayStatus === "disconnected",
        bobIdxOffline,
      );

      // Sending while disconnected shows warning toast instead of silently dropping
      bobUi.send({ type: "local.chat.send", text: "Should warn while offline" });
      const offlineToast = await bobUi.waitFor(
        "local.toast",
        (t) => t.level === "warning" && t.message.includes("disconnected"),
        bobIdxOffline,
      );
      expect(offlineToast.level).toBe("warning");

      // Restart Relay on same port backed by persistent SQLite DB
      relay = await startRelayServer({
        host: "127.0.0.1",
        port: relayPort,
        dbPath: relayDbPath,
      });

      // Alice reconnects first and sends a message while Bob is still reconnecting
      aliceUi.send({ type: "local.relay.reconnect" });
      await aliceUi.waitFor(
        "local.relay.event",
        (m) => m.event.type === "room.snapshot",
        aliceIdxOffline,
      );
      aliceUi.send({
        type: "local.chat.send",
        text: "Missed while Bob was reconnecting",
      });
      await aliceUi.waitFor(
        "local.relay.event",
        (m) =>
          m.event.type === "chat.message" &&
          m.event.message.text === "Missed while Bob was reconnecting",
        aliceIdxOffline,
      );

      // Bob triggers Reconnect Now -> receives snapshot with missed message AND re-registers @Bob-Remote
      bobUi.send({ type: "local.relay.reconnect" });
      const recoverySnap = await bobUi.waitFor(
        "local.relay.event",
        (m) => m.event.type === "room.snapshot",
        bobIdxOffline,
      );
      expect(recoverySnap.event.type).toBe("room.snapshot");
      if (recoverySnap.event.type === "room.snapshot") {
        expect(
          recoverySnap.event.snapshot.messages.some(
            (m) => m.text === "Missed while Bob was reconnecting",
          ),
        ).toBe(true);
      }

      const reRegEvt = await aliceUi.waitFor(
        "local.relay.event",
        (m) => m.event.type === "agent.registered" && m.event.agent.handle === "Bob-Remote",
        aliceIdxOffline,
      );
      expect(reRegEvt.event.type).toBe("agent.registered");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
