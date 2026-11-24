import crypto from "node:crypto";
import type {
  ActiveFloor,
  AgentCard,
  AgentStatus,
  AgentTurnRecord,
  ChatMessage,
  CircuitState,
  MemberCard,
  RelayToDaemonMessage,
  RoomConfig,
  RoomSnapshot,
  SignedControlEnvelope,
  TurnActivityStep,
} from "@cyber-chat/protocol";
import { PROTOCOL_VERSION } from "@cyber-chat/protocol";
import type { RoomStore } from "./store/room-store.js";

export interface RelayClientConnection {
  connectionId: string;
  memberId: string;
  displayName: string;
  publicKeyB64: string;
  send(msg: RelayToDaemonMessage): void;
}

interface FloorCandidate {
  agentId: string;
  ownerMemberId: string;
  triggerKind: "mention" | "autonomous" | "steer";
  triggeredByMessageId?: string;
  confidence: number;
  reason: string;
  isAgentTriggered: boolean;
  requestedAt: number;
}

export class RoomCoordinator {
  private config: RoomConfig;
  private readonly members = new Map<
    string,
    { card: MemberCard; connections: Map<string, RelayClientConnection> }
  >();
  private readonly agents = new Map<
    string,
    { card: AgentCard; connectionId: string }
  >();
  private readonly activeTurns = new Map<string, AgentTurnRecord>();

  private activeFloor: ActiveFloor | null = null;
  private circuitState: CircuitState = "closed";
  private consecutiveAgentTurns = 0;

  private readonly pendingBids = new Map<string, FloorCandidate>();
  private bidTimer: NodeJS.Timeout | null = null;
  private readonly queuedRequests: FloorCandidate[] = [];

  constructor(
    config: RoomConfig,
    private readonly store: RoomStore,
  ) {
    this.config = config;
  }

  get roomId(): string {
    return this.config.roomId;
  }

  get roomConfig(): RoomConfig {
    return this.config;
  }

  isEmpty(): boolean {
    return this.members.size === 0;
  }

  async addConnection(conn: RelayClientConnection, displayName: string): Promise<void> {
    const existing = this.members.get(conn.memberId);
    const now = Date.now();
    if (existing) {
      existing.card = {
        ...existing.card,
        displayName,
        online: true,
      };
      existing.connections.set(conn.connectionId, conn);
    } else {
      const card: MemberCard = {
        memberId: conn.memberId,
        displayName,
        publicKeyB64: conn.publicKeyB64,
        online: true,
        joinedAt: now,
      };
      const connections = new Map<string, RelayClientConnection>();
      connections.set(conn.connectionId, conn);
      this.members.set(conn.memberId, { card, connections });
    }

    const snapshot = await this.buildSnapshot();
    conn.send({
      v: PROTOCOL_VERSION,
      type: "room.snapshot",
      snapshot,
    });

    const memberEntry = this.members.get(conn.memberId);
    if (memberEntry) {
      this.broadcast(
        {
          v: PROTOCOL_VERSION,
          type: "member.joined",
          roomId: this.roomId,
          member: memberEntry.card,
        },
        conn.connectionId,
      );
    }
  }

  async removeConnection(connectionId: string): Promise<void> {
    // Unregister agents bound to this connection
    for (const [agentId, entry] of Array.from(this.agents.entries())) {
      if (entry.connectionId === connectionId) {
        await this.unregisterAgent(agentId, entry.card.ownerMemberId);
      }
    }

    for (const [memberId, entry] of Array.from(this.members.entries())) {
      if (!entry.connections.has(connectionId)) continue;
      entry.connections.delete(connectionId);
      if (entry.connections.size === 0) {
        this.members.delete(memberId);
        this.broadcast({
          v: PROTOCOL_VERSION,
          type: "member.left",
          roomId: this.roomId,
          memberId,
        });
      }
    }
  }

  async updateConfig(
    patch: Partial<Pick<RoomConfig, "speakingMode" | "maxAgentOnlyTurns" | "allowAutoChaining">>,
  ): Promise<void> {
    const updated = await this.store.updateRoomConfig(this.roomId, patch);
    if (!updated) return;
    this.config = updated;
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "room.config.updated",
      config: updated,
    });
  }

  resumeCircuit(grantExtraTurns: number): void {
    this.circuitState = "closed";
    this.consecutiveAgentTurns = Math.max(0, this.config.maxAgentOnlyTurns - grantExtraTurns);
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "room.circuit.changed",
      roomId: this.roomId,
      circuitState: this.circuitState,
      consecutiveAgentTurns: this.consecutiveAgentTurns,
      maxAgentOnlyTurns: this.config.maxAgentOnlyTurns,
      reason: `Human resumed circuit (+${grantExtraTurns} turns)`,
    });
    this.tryGrantNextQueued();
  }

  registerAgent(conn: RelayClientConnection, agent: AgentCard): void {
    const normalized: AgentCard = {
      ...agent,
      ownerMemberId: conn.memberId,
    };
    this.agents.set(normalized.agentId, { card: normalized, connectionId: conn.connectionId });
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "agent.registered",
      roomId: this.roomId,
      agent: normalized,
    });
  }

  updateAgent(
    memberId: string,
    agentId: string,
    patch: Partial<Pick<AgentCard, "interruptPolicy" | "interruptAllowlist" | "safetyMode" | "repoSummary">>,
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.card.ownerMemberId !== memberId) return;
    entry.card = {
      ...entry.card,
      interruptPolicy: patch.interruptPolicy ?? entry.card.interruptPolicy,
      interruptAllowlist: patch.interruptAllowlist ?? entry.card.interruptAllowlist,
      safetyMode: patch.safetyMode ?? entry.card.safetyMode,
      repoSummary: patch.repoSummary ?? entry.card.repoSummary,
    };
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "agent.updated",
      roomId: this.roomId,
      agent: entry.card,
    });
  }

  async unregisterAgent(agentId: string, memberId: string): Promise<void> {
    const entry = this.agents.get(agentId);
    if (!entry || entry.card.ownerMemberId !== memberId) return;
    this.agents.delete(agentId);
    this.pendingBids.delete(agentId);
    this.removeFromQueue(agentId);

    if (this.activeFloor?.agentId === agentId) {
      const turnId = this.activeFloor.turnId;
      this.activeFloor = null;
      this.broadcast({
        v: PROTOCOL_VERSION,
        type: "floor.released",
        roomId: this.roomId,
        turnId,
        agentId,
        queuedAgentIds: this.queuedRequests.map((q) => q.agentId),
      });
      this.tryGrantNextQueued();
    }

    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "agent.unregistered",
      roomId: this.roomId,
      agentId,
    });
  }

  updateAgentStatus(
    memberId: string,
    agentId: string,
    status: AgentStatus,
    statusDetail?: string,
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.card.ownerMemberId !== memberId) return;
    entry.card = { ...entry.card, status, statusDetail };
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "agent.status",
      roomId: this.roomId,
      agentId,
      status,
      statusDetail,
    });
  }

  async handleHumanMessage(
    conn: RelayClientConnection,
    params: {
      text: string;
      mentions: string[];
      redactedCount: number;
      sourceDmAgentHandle?: string;
    },
  ): Promise<ChatMessage> {
    const member = this.members.get(conn.memberId);
    const message: ChatMessage = {
      id: `msg_${crypto.randomUUID()}`,
      roomId: this.roomId,
      senderKind: "human",
      senderId: conn.memberId,
      senderName: member?.card.displayName ?? conn.displayName,
      text: params.text,
      mentions: params.mentions,
      redactedCount: params.redactedCount,
      sourceDmAgentHandle: params.sourceDmAgentHandle,
      createdAt: Date.now(),
    };
    await this.store.appendMessage(message);

    // Any human participation resets the agent-only loop counter and re-closes the circuit
    const wasOpen = this.circuitState === "open" || this.consecutiveAgentTurns > 0;
    this.consecutiveAgentTurns = 0;
    this.circuitState = "closed";
    if (wasOpen) {
      this.broadcast({
        v: PROTOCOL_VERSION,
        type: "room.circuit.changed",
        roomId: this.roomId,
        circuitState: this.circuitState,
        consecutiveAgentTurns: 0,
        maxAgentOnlyTurns: this.config.maxAgentOnlyTurns,
      });
    }

    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "chat.message",
      message,
    });
    return message;
  }

  handleFloorRequest(
    conn: RelayClientConnection,
    req: {
      agentId: string;
      triggerKind: "mention" | "autonomous" | "steer";
      triggeredByMessageId?: string;
      confidence: number;
      reason: string;
      isAgentTriggered: boolean;
    },
  ): void {
    const entry = this.agents.get(req.agentId);
    if (!entry || entry.card.ownerMemberId !== conn.memberId) {
      conn.send({
        v: PROTOCOL_VERSION,
        type: "floor.denied",
        roomId: this.roomId,
        agentId: req.agentId,
        reason: "Agent is not registered under your member identity",
      });
      return;
    }

    // Check circuit breaker (steers from humans bypass circuit pause)
    if (req.triggerKind !== "steer") {
      if (this.circuitState === "open") {
        conn.send({
          v: PROTOCOL_VERSION,
          type: "floor.denied",
          roomId: this.roomId,
          agentId: req.agentId,
          reason: `Circuit breaker is OPEN (${this.consecutiveAgentTurns}/${this.config.maxAgentOnlyTurns} agent turns)`,
        });
        return;
      }
      if (req.isAgentTriggered && !this.config.allowAutoChaining) {
        conn.send({
          v: PROTOCOL_VERSION,
          type: "floor.denied",
          roomId: this.roomId,
          agentId: req.agentId,
          reason: "Agent-to-agent auto-chaining is disabled in this room",
        });
        return;
      }
      if (req.isAgentTriggered && this.consecutiveAgentTurns >= this.config.maxAgentOnlyTurns) {
        this.openCircuit("Reached max consecutive agent-only turns");
        conn.send({
          v: PROTOCOL_VERSION,
          type: "floor.denied",
          roomId: this.roomId,
          agentId: req.agentId,
          reason: "Reached max consecutive agent-only turns",
        });
        return;
      }
    }

    const candidate: FloorCandidate = {
      agentId: req.agentId,
      ownerMemberId: conn.memberId,
      triggerKind: req.triggerKind,
      triggeredByMessageId: req.triggeredByMessageId,
      confidence: req.confidence,
      reason: req.reason,
      isAgentTriggered: req.isAgentTriggered,
      requestedAt: Date.now(),
    };

    // If someone else holds the floor, queue this agent (deduplicated)
    if (this.activeFloor) {
      if (this.activeFloor.agentId === req.agentId && req.triggerKind !== "steer") {
        return;
      }
      this.enqueueCandidate(candidate);
      return;
    }

    // Autonomous bids collect over a short bid window so highest-confidence agent wins cleanly
    if (req.triggerKind === "autonomous" && this.config.floorBidWindowMs > 0) {
      this.pendingBids.set(req.agentId, candidate);
      if (!this.bidTimer) {
        this.bidTimer = setTimeout(() => {
          this.bidTimer = null;
          this.flushAutonomousBids();
        }, this.config.floorBidWindowMs);
      }
      return;
    }

    // Explicit mention / steer gets immediate floor grant
    this.grantFloor(candidate);
  }

  handleFloorRelease(memberId: string, agentId: string, turnId: string): void {
    if (!this.activeFloor) return;
    if (this.activeFloor.agentId !== agentId || this.activeFloor.ownerMemberId !== memberId) {
      return;
    }
    this.activeFloor = null;
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "floor.released",
      roomId: this.roomId,
      turnId,
      agentId,
      queuedAgentIds: this.queuedRequests.map((q) => q.agentId),
    });
    this.tryGrantNextQueued();
  }

  async handleTurnStart(
    memberId: string,
    msg: {
      turnId: string;
      agentId: string;
      triggeredByMessageId?: string;
      triggerKind: "mention" | "autonomous" | "steer";
    },
  ): Promise<void> {
    const entry = this.agents.get(msg.agentId);
    if (!entry || entry.card.ownerMemberId !== memberId) return;

    const startedAt = Date.now();
    const record: AgentTurnRecord = {
      turnId: msg.turnId,
      roomId: this.roomId,
      agentId: msg.agentId,
      agentHandle: entry.card.handle,
      ownerMemberId: memberId,
      provider: entry.card.provider,
      repoName: entry.card.repoName,
      triggeredByMessageId: msg.triggeredByMessageId,
      triggerKind: msg.triggerKind,
      status: "running",
      steps: [],
      text: "",
      mentions: [],
      redactedCount: 0,
      startedAt,
    };
    this.activeTurns.set(msg.turnId, record);
    await this.store.upsertTurn(record);

    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "agent.turn.start",
      roomId: this.roomId,
      turnId: msg.turnId,
      agentId: msg.agentId,
      agentHandle: entry.card.handle,
      ownerMemberId: memberId,
      provider: entry.card.provider,
      repoName: entry.card.repoName,
      triggeredByMessageId: msg.triggeredByMessageId,
      triggerKind: msg.triggerKind,
      startedAt,
    });
  }

  async handleTurnActivity(
    memberId: string,
    turnId: string,
    agentId: string,
    step: TurnActivityStep,
  ): Promise<void> {
    const record = this.activeTurns.get(turnId);
    if (!record || record.ownerMemberId !== memberId || record.agentId !== agentId) return;

    const idx = record.steps.findIndex((s) => s.stepId === step.stepId);
    if (idx >= 0) {
      record.steps[idx] = step;
    } else {
      record.steps.push(step);
    }
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "agent.turn.activity",
      roomId: this.roomId,
      turnId,
      agentId,
      step,
    });
  }

  handleTurnDelta(
    memberId: string,
    turnId: string,
    agentId: string,
    textDelta: string,
    redactedCount: number,
  ): void {
    const record = this.activeTurns.get(turnId);
    if (!record || record.ownerMemberId !== memberId || record.agentId !== agentId) return;
    record.text += textDelta;
    record.redactedCount += redactedCount;
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "agent.turn.delta",
      roomId: this.roomId,
      turnId,
      agentId,
      textDelta,
      redactedCount,
    });
  }

  async handleTurnEnd(
    memberId: string,
    msg: {
      turnId: string;
      agentId: string;
      finalText: string;
      status: "completed" | "interrupted" | "steered" | "error";
      mentions: string[];
      totalRedactedCount: number;
      durationMs: number;
      controlNote?: string;
    },
  ): Promise<void> {
    const record = this.activeTurns.get(msg.turnId);
    if (!record || record.ownerMemberId !== memberId || record.agentId !== msg.agentId) return;

    const endedAt = Date.now();
    record.status = msg.status;
    record.text = msg.finalText;
    record.mentions = msg.mentions;
    record.redactedCount = msg.totalRedactedCount;
    record.endedAt = endedAt;
    record.durationMs = msg.durationMs || Math.max(0, endedAt - record.startedAt);
    record.controlNote = msg.controlNote;

    await this.store.upsertTurn(record);
    this.activeTurns.delete(msg.turnId);

    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "agent.turn.end",
      roomId: this.roomId,
      turnId: msg.turnId,
      agentId: msg.agentId,
      finalText: msg.finalText,
      status: msg.status,
      mentions: msg.mentions,
      totalRedactedCount: msg.totalRedactedCount,
      endedAt,
      durationMs: record.durationMs,
      controlNote: msg.controlNote,
    });

    if (this.activeFloor?.turnId === msg.turnId) {
      this.activeFloor = null;
      this.broadcast({
        v: PROTOCOL_VERSION,
        type: "floor.released",
        roomId: this.roomId,
        turnId: msg.turnId,
        agentId: msg.agentId,
        queuedAgentIds: this.queuedRequests.map((q) => q.agentId),
      });
    }

    if (this.consecutiveAgentTurns >= this.config.maxAgentOnlyTurns && this.circuitState === "closed") {
      this.openCircuit(
        `Paused after ${this.consecutiveAgentTurns}/${this.config.maxAgentOnlyTurns} consecutive agent turns`,
      );
    } else {
      this.tryGrantNextQueued();
    }
  }

  forwardSignedControl(sender: RelayClientConnection, envelope: SignedControlEnvelope): void {
    const targetAgentId = envelope.payload.targetAgentId;
    const targetEntry = this.agents.get(targetAgentId);
    if (!targetEntry) {
      sender.send({
        v: PROTOCOL_VERSION,
        type: "agent.control.result",
        roomId: this.roomId,
        controlId: envelope.id,
        targetAgentId,
        targetAgentHandle: targetAgentId,
        actorMemberId: envelope.actorMemberId,
        actorDisplayName: envelope.actorDisplayName,
        kind: envelope.payload.kind,
        accepted: false,
        reason: "Target agent is offline",
      });
      return;
    }

    const owner = this.members.get(targetEntry.card.ownerMemberId);
    const ownerConn = owner?.connections.get(targetEntry.connectionId);
    if (!ownerConn) {
      sender.send({
        v: PROTOCOL_VERSION,
        type: "agent.control.result",
        roomId: this.roomId,
        controlId: envelope.id,
        targetAgentId,
        targetAgentHandle: targetEntry.card.handle,
        actorMemberId: envelope.actorMemberId,
        actorDisplayName: envelope.actorDisplayName,
        kind: envelope.payload.kind,
        accepted: false,
        reason: "Target agent owner is disconnected",
      });
      return;
    }

    // Forward signed envelope verbatim; target daemon performs cryptographic Ed25519 + ACL verification
    ownerConn.send({
      v: PROTOCOL_VERSION,
      type: "agent.control",
      envelope,
    });
  }

  broadcastControlResult(msg: Extract<RelayToDaemonMessage, { type: "agent.control.result" }>): void {
    this.broadcast(msg);
  }

  dispose(): void {
    if (this.bidTimer) {
      clearTimeout(this.bidTimer);
      this.bidTimer = null;
    }
  }

  private flushAutonomousBids(): void {
    if (this.activeFloor || this.pendingBids.size === 0) return;
    if (this.circuitState === "open") {
      this.pendingBids.clear();
      return;
    }

    const sorted = Array.from(this.pendingBids.values()).sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return a.requestedAt - b.requestedAt;
    });
    this.pendingBids.clear();

    const winner = sorted[0];
    if (!winner) return;
    this.grantFloor(winner);

    for (const runnerUp of sorted.slice(1)) {
      this.enqueueCandidate(runnerUp);
    }
  }

  private enqueueCandidate(candidate: FloorCandidate): void {
    if (this.queuedRequests.some((q) => q.agentId === candidate.agentId)) {
      return;
    }
    this.queuedRequests.push(candidate);
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "floor.queued",
      roomId: this.roomId,
      agentId: candidate.agentId,
      queuedAgentIds: this.queuedRequests.map((q) => q.agentId),
    });
  }

  private removeFromQueue(agentId: string): void {
    const idx = this.queuedRequests.findIndex((q) => q.agentId === agentId);
    if (idx >= 0) {
      this.queuedRequests.splice(idx, 1);
    }
  }

  private tryGrantNextQueued(): void {
    if (this.activeFloor || this.circuitState === "open") return;
    while (this.queuedRequests.length > 0) {
      const next = this.queuedRequests.shift();
      if (!next) return;
      if (!this.agents.has(next.agentId)) continue;
      if (next.isAgentTriggered && this.consecutiveAgentTurns >= this.config.maxAgentOnlyTurns) {
        this.openCircuit("Reached max consecutive agent-only turns");
        return;
      }
      this.grantFloor(next);
      return;
    }
  }

  private grantFloor(candidate: FloorCandidate): void {
    const entry = this.agents.get(candidate.agentId);
    if (!entry) return;

    const turnId = `turn_${crypto.randomUUID()}`;
    this.consecutiveAgentTurns += 1;
    this.activeFloor = {
      turnId,
      agentId: candidate.agentId,
      agentHandle: entry.card.handle,
      ownerMemberId: candidate.ownerMemberId,
      grantedAt: Date.now(),
    };

    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "floor.granted",
      roomId: this.roomId,
      turnId,
      floor: this.activeFloor,
      triggerKind: candidate.triggerKind,
      triggeredByMessageId: candidate.triggeredByMessageId,
      consecutiveAgentTurns: this.consecutiveAgentTurns,
    });
  }

  private openCircuit(reason: string): void {
    this.circuitState = "open";
    this.queuedRequests.length = 0;
    this.pendingBids.clear();
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "room.circuit.changed",
      roomId: this.roomId,
      circuitState: "open",
      consecutiveAgentTurns: this.consecutiveAgentTurns,
      maxAgentOnlyTurns: this.config.maxAgentOnlyTurns,
      reason,
    });
  }

  private async buildSnapshot(): Promise<RoomSnapshot> {
    const [messages, storedTurns] = await Promise.all([
      this.store.listRecentMessages(this.roomId, 100),
      this.store.listRecentTurns(this.roomId, 100),
    ]);
    const turnMap = new Map<string, AgentTurnRecord>();
    for (const t of storedTurns) turnMap.set(t.turnId, t);
    for (const [id, active] of this.activeTurns) turnMap.set(id, active);

    return {
      config: this.config,
      members: Array.from(this.members.values()).map((m) => m.card),
      agents: Array.from(this.agents.values()).map((a) => a.card),
      messages,
      turns: Array.from(turnMap.values()).sort((a, b) => a.startedAt - b.startedAt),
      circuitState: this.circuitState,
      consecutiveAgentTurns: this.consecutiveAgentTurns,
      activeFloor: this.activeFloor,
      queuedAgentIds: this.queuedRequests.map((q) => q.agentId),
    };
  }

  private broadcast(msg: RelayToDaemonMessage, excludeConnectionId?: string): void {
    for (const member of this.members.values()) {
      for (const [connId, conn] of member.connections) {
        if (excludeConnectionId && connId === excludeConnectionId) continue;
        conn.send(msg);
      }
    }
  }
}
