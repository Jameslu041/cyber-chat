import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { DaemonToUiMessage, UiToDaemonMessage } from "@cyber-chat/protocol";
import { generateIdentity } from "@cyber-chat/core";
import { startRelayServer, type RelayServerInstance } from "../../relay/src/server.js";
import { isReadOnlyShellCommand } from "./adapters/types.js";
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

describe("Read-only shell classifier", () => {
  it("allows safe read-only commands and blocks mutating or chained commands", () => {
    expect(isReadOnlyShellCommand("git status")).toBe(true);
    expect(isReadOnlyShellCommand("git diff HEAD~1")).toBe(true);
    expect(isReadOnlyShellCommand("rg orderController src/ | head -n 20")).toBe(true);
    expect(isReadOnlyShellCommand("rm -rf /tmp/foo")).toBe(false);
    expect(isReadOnlyShellCommand("git commit -m test")).toBe(false);
    expect(isReadOnlyShellCommand("echo secret > .env")).toBe(false);
    expect(isReadOnlyShellCommand("ls && touch pwn")).toBe(false);
    expect(isReadOnlyShellCommand("find . -delete")).toBe(false);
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

    // 3. Cross-agent handoff + Secret Redaction
    bobUi.send({
      type: "local.chat.send",
      text: "@Alice-BE investigate 500 error [SIM_SECRET] [SIM_HANDOFF:@Bob-FE]",
    });

    const aliceTurnEnd = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceAgentId,
    );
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

    const escTurnEnd = await bobUi.waitFor(
      "local.relay.event",
      (m) => m.event.type === "agent.turn.end" && m.event.agentId === aliceAgentId,
      bobIdxBeforeEsc,
    );
    expect(escTurnEnd.event.type).toBe("agent.turn.end");
    if (escTurnEnd.event.type === "agent.turn.end") {
      expect(escTurnEnd.event.finalText).toContain("Keep internal flag private");
    }

    // Standalone 1:1 Private DM between Alice and @Alice-BE stays strictly local
    const bobCountBeforeDm = bobUi.events.length;
    aliceUi.send({
      type: "local.dm.send",
      agentId: aliceAgentId,
      text: "Private check: don't mention our Q4 migration plan",
    });
    const dmEnd = await aliceUi.waitFor("local.dm.turn.end");
    expect(dmEnd.finalText).toContain("Private DM from @Alice-BE");
    expect(bobUi.events.length).toBe(bobCountBeforeDm);
  });
});
