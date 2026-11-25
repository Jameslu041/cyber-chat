import crypto from "node:crypto";
import type {
  ActiveFloor,
  AgentCard,
  AgentStatus,
  AgentTurnRecord,
  ChatAttachment,
  ChatMessage,
  CircuitState,
  MemberCard,
  MessageReplyRef,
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

interface MentionOrderEntry {
  orderedAgentIds: string[];
  grantedAgentIds: Set<string>;
}

interface PendingMentionGroup {
  messageId: string;
  candidates: Map<string, FloorCandidate>;
  timer: NodeJS.Timeout | null;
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
  private floorTimer: NodeJS.Timeout | null = null;
  private readonly floorTimeoutMs: number;
  private readonly mentionOrderWindowMs: number;
  private readonly queuedRequests: FloorCandidate[] = [];
  private readonly mentionOrders = new Map<string, MentionOrderEntry>();
  private readonly pendingMentionGroups = new Map<string, PendingMentionGroup>();

  constructor(
    config: RoomConfig,
    private readonly store: RoomStore,
    options?: { floorTimeoutMs?: number; mentionOrderWindowMs?: number },
  ) {
    this.config = config;
    this.floorTimeoutMs = options?.floorTimeoutMs ?? 5 * 60_000;
    this.mentionOrderWindowMs = options?.mentionOrderWindowMs ?? 350;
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

  registerAgent(conn: RelayClientConnection, agent: AgentCard): boolean {
    const requestedLower = agent.handle.toLowerCase();
    for (const [existingId, existing] of this.agents.entries()) {
      if (existingId !== agent.agentId && existing.card.handle.toLowerCase() === requestedLower) {
        conn.send({
          v: PROTOCOL_VERSION,
          type: "error",
          code: "DUPLICATE_HANDLE",
          message: `Agent handle @${agent.handle} is already in use in this room`,
        });
        return false;
      }
    }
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
    return true;
  }

  updateAgent(
    memberId: string,
    agentId: string,
    patch: Partial<
      Pick<
        AgentCard,
        | "interruptPolicy"
        | "interruptAllowlist"
        | "safetyMode"
        | "repoSummary"
        | "vendor"
        | "model"
        | "reasoningEffort"
      >
    >,
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.card.ownerMemberId !== memberId) return;
    entry.card = {
      ...entry.card,
      interruptPolicy: patch.interruptPolicy ?? entry.card.interruptPolicy,
      interruptAllowlist: patch.interruptAllowlist ?? entry.card.interruptAllowlist,
      safetyMode: patch.safetyMode ?? entry.card.safetyMode,
      repoSummary: patch.repoSummary ?? entry.card.repoSummary,
      vendor: patch.vendor ?? entry.card.vendor,
      model: patch.model ?? entry.card.model,
      reasoningEffort: patch.reasoningEffort ?? entry.card.reasoningEffort,
    };
    if (
      patch.vendor !== undefined ||
      patch.model !== undefined ||
      patch.reasoningEffort !== undefined
    ) {
      for (const turn of this.activeTurns.values()) {
        if (turn.agentId === agentId) {
          turn.vendor = entry.card.vendor;
          turn.model = entry.card.model;
          turn.reasoningEffort = entry.card.reasoningEffort;
        }
      }
    }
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

    for (const [msgId, group] of Array.from(this.pendingMentionGroups.entries())) {
      group.candidates.delete(agentId);
      if (group.candidates.size === 0) {
        if (group.timer) {
          clearTimeout(group.timer);
          group.timer = null;
        }
        this.pendingMentionGroups.delete(msgId);
        continue;
      }
      const orderEntry = this.mentionOrders.get(msgId);
      if (!orderEntry) {
        this.flushMentionGroup(msgId);
        continue;
      }
      const lowestRank = Math.min(
        ...Array.from(group.candidates.keys()).map((id) => {
          const idx = orderEntry.orderedAgentIds.indexOf(id);
          return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
        }),
      );
      if (!this.hasMissingEarlierOnlineMention(orderEntry, lowestRank, group.candidates)) {
        this.flushMentionGroup(msgId);
      }
    }

    const endedAt = Date.now();
    const turnsToFinalize: AgentTurnRecord[] = [];
    for (const [turnId, record] of Array.from(this.activeTurns.entries())) {
      if (record.agentId !== agentId) continue;
      record.status = "interrupted";
      record.endedAt = endedAt;
      record.durationMs = Math.max(0, endedAt - record.startedAt);
      record.controlNote = "Agent disconnected";
      this.activeTurns.delete(turnId);
      turnsToFinalize.push(record);
    }

    const releasedFloorTurnId =
      this.activeFloor?.agentId === agentId ? this.activeFloor.turnId : null;
    if (releasedFloorTurnId) {
      this.clearFloorTimer();
      this.activeFloor = null;
    }

    for (const record of turnsToFinalize) {
      const durationMs = record.durationMs ?? Math.max(0, endedAt - record.startedAt);
      await this.store.upsertTurn(record);
      this.broadcast({
        v: PROTOCOL_VERSION,
        type: "agent.turn.end",
        roomId: this.roomId,
        turnId: record.turnId,
        agentId: record.agentId,
        finalText: record.text,
        status: "interrupted",
        mentions: record.mentions,
        totalRedactedCount: record.redactedCount,
        endedAt,
        durationMs,
        controlNote: record.controlNote,
      });
    }

    if (releasedFloorTurnId) {
      this.broadcast({
        v: PROTOCOL_VERSION,
        type: "floor.released",
        roomId: this.roomId,
        turnId: releasedFloorTurnId,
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
    if (this.activeFloor?.agentId === agentId) {
      this.resetFloorTimer(this.activeFloor.turnId, agentId);
    }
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
      attachments?: ChatAttachment[];
      replyTo?: MessageReplyRef;
      redactedCount: number;
      sourceDmAgentHandle?: string;
    },
  ): Promise<ChatMessage | null> {
    const attachments = params.attachments ?? [];
    if (!params.text.trim() && attachments.length === 0) {
      return null;
    }
    const member = this.members.get(conn.memberId);
    const message: ChatMessage = {
      id: `msg_${crypto.randomUUID()}`,
      roomId: this.roomId,
      senderKind: "human",
      senderId: conn.memberId,
      senderName: member?.card.displayName ?? conn.displayName,
      text: params.text,
      mentions: params.mentions,
      attachments,
      replyTo: params.replyTo,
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

    this.recordMentionOrder(message.id, message.mentions);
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

    // Explicit mention: hold briefly only when an earlier-mentioned online agent hasn't requested yet
    if (
      req.triggerKind === "mention" &&
      req.triggeredByMessageId &&
      this.mentionOrderWindowMs > 0
    ) {
      const msgId = req.triggeredByMessageId;
      const orderEntry = this.mentionOrders.get(msgId);
      const rank = orderEntry ? orderEntry.orderedAgentIds.indexOf(req.agentId) : -1;
      if (orderEntry && rank >= 0) {
        if (
          this.pendingMentionGroups.has(msgId) ||
          this.hasMissingEarlierOnlineMention(orderEntry, rank)
        ) {
          let group = this.pendingMentionGroups.get(msgId);
          if (!group) {
            group = { messageId: msgId, candidates: new Map(), timer: null };
            this.pendingMentionGroups.set(msgId, group);
          }
          group.candidates.set(req.agentId, candidate);
          const lowestRank = Math.min(
            ...Array.from(group.candidates.keys()).map((id) => {
              const idx = orderEntry.orderedAgentIds.indexOf(id);
              return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
            }),
          );
          if (!this.hasMissingEarlierOnlineMention(orderEntry, lowestRank, group.candidates)) {
            this.flushMentionGroup(msgId);
          } else if (!group.timer) {
            group.timer = setTimeout(() => {
              this.flushMentionGroup(msgId);
            }, this.mentionOrderWindowMs);
          }
          return;
        }
      }
    }

    // Explicit mention (first/ordered) / steer gets immediate floor grant
    this.grantFloor(candidate);
  }

  handleFloorRelease(memberId: string, agentId: string, turnId: string): void {
    if (!this.activeFloor) return;
    if (this.activeFloor.agentId !== agentId || this.activeFloor.ownerMemberId !== memberId) {
      return;
    }
    this.clearFloorTimer();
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
      vendor: entry.card.vendor,
      model: entry.card.model,
      reasoningEffort: entry.card.reasoningEffort,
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
      vendor: entry.card.vendor,
      model: entry.card.model,
      reasoningEffort: entry.card.reasoningEffort,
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
    if (this.activeFloor?.turnId === turnId) {
      this.resetFloorTimer(turnId, agentId);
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
    if (this.activeFloor?.turnId === turnId) {
      this.resetFloorTimer(turnId, agentId);
    }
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

    if (msg.status === "completed" && msg.mentions.length > 0) {
      this.recordMentionOrder(msg.turnId, msg.mentions, msg.agentId);
    }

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
      this.clearFloorTimer();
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

  handleControlResult(
    senderMemberId: string,
    msg: Extract<RelayToDaemonMessage, { type: "agent.control.result" }>,
  ): boolean {
    const entry = this.agents.get(msg.targetAgentId);
    if (!entry || entry.card.ownerMemberId !== senderMemberId) {
      return false;
    }
    this.broadcast(msg);
    return true;
  }

  dispose(): void {
    if (this.bidTimer) {
      clearTimeout(this.bidTimer);
      this.bidTimer = null;
    }
    this.clearPendingMentionGroups();
    this.clearFloorTimer();
  }

  private recordMentionOrder(
    messageId: string,
    mentions: string[],
    excludeAgentId?: string,
  ): void {
    if (mentions.length < 2) return;
    const orderedAgentIds: string[] = [];
    const seen = new Set<string>();
    for (const handle of mentions) {
      const lower = handle.toLowerCase();
      for (const [agentId, entry] of this.agents.entries()) {
        if (excludeAgentId && agentId === excludeAgentId) continue;
        if (entry.card.handle.toLowerCase() === lower) {
          if (!seen.has(agentId)) {
            seen.add(agentId);
            orderedAgentIds.push(agentId);
          }
          break;
        }
      }
    }
    if (orderedAgentIds.length > 1) {
      this.mentionOrders.set(messageId, {
        orderedAgentIds,
        grantedAgentIds: new Set(),
      });
      while (this.mentionOrders.size > 50) {
        const oldestKey = this.mentionOrders.keys().next().value;
        if (oldestKey === undefined) break;
        this.mentionOrders.delete(oldestKey);
      }
    }
  }

  private hasMissingEarlierOnlineMention(
    orderEntry: MentionOrderEntry,
    rank: number,
    presentCandidates?: Map<string, FloorCandidate>,
  ): boolean {
    for (let idx = 0; idx < rank; idx++) {
      const earlierId = orderEntry.orderedAgentIds[idx];
      if (!earlierId) continue;
      if (
        this.agents.has(earlierId) &&
        !orderEntry.grantedAgentIds.has(earlierId) &&
        !presentCandidates?.has(earlierId)
      ) {
        return true;
      }
    }
    return false;
  }

  private flushMentionGroup(messageId: string): void {
    const group = this.pendingMentionGroups.get(messageId);
    if (!group) return;
    this.pendingMentionGroups.delete(messageId);
    if (group.timer) {
      clearTimeout(group.timer);
      group.timer = null;
    }
    if (this.circuitState === "open") return;

    const orderEntry = this.mentionOrders.get(messageId);
    const rankOf = (agentId: string): number => {
      if (!orderEntry) return Number.MAX_SAFE_INTEGER;
      const idx = orderEntry.orderedAgentIds.indexOf(agentId);
      return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
    };

    const sorted = Array.from(group.candidates.values())
      .filter((c) => this.agents.has(c.agentId))
      .sort((a, b) => {
        const ra = rankOf(a.agentId);
        const rb = rankOf(b.agentId);
        if (ra !== rb) return ra - rb;
        return a.requestedAt - b.requestedAt;
      });
    if (sorted.length === 0) return;

    if (!this.activeFloor) {
      const winner = sorted[0]!;
      if (winner.isAgentTriggered && this.consecutiveAgentTurns >= this.config.maxAgentOnlyTurns) {
        this.openCircuit("Reached max consecutive agent-only turns");
        return;
      }
      this.grantFloor(winner);
      for (const rest of sorted.slice(1)) {
        this.enqueueCandidate(rest);
      }
    } else {
      for (const cand of sorted) {
        this.enqueueCandidate(cand);
      }
    }
  }

  private clearPendingMentionGroups(): void {
    for (const group of this.pendingMentionGroups.values()) {
      if (group.timer) {
        clearTimeout(group.timer);
        group.timer = null;
      }
    }
    this.pendingMentionGroups.clear();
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
    let insertIdx = this.queuedRequests.length;
    if (candidate.triggerKind === "mention" && candidate.triggeredByMessageId) {
      const orderEntry = this.mentionOrders.get(candidate.triggeredByMessageId);
      const rank = orderEntry ? orderEntry.orderedAgentIds.indexOf(candidate.agentId) : -1;
      if (orderEntry && rank >= 0) {
        const idx = this.queuedRequests.findIndex((q) => {
          if (
            q.triggerKind !== "mention" ||
            q.triggeredByMessageId !== candidate.triggeredByMessageId
          ) {
            return false;
          }
          const qRank = orderEntry.orderedAgentIds.indexOf(q.agentId);
          return qRank > rank;
        });
        if (idx >= 0) {
          insertIdx = idx;
        }
      }
    }
    this.queuedRequests.splice(insertIdx, 0, candidate);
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

    if (candidate.triggeredByMessageId) {
      this.mentionOrders.get(candidate.triggeredByMessageId)?.grantedAgentIds.add(candidate.agentId);
    }

    const turnId = `turn_${crypto.randomUUID()}`;
    this.consecutiveAgentTurns += 1;
    this.activeFloor = {
      turnId,
      agentId: candidate.agentId,
      agentHandle: entry.card.handle,
      ownerMemberId: candidate.ownerMemberId,
      grantedAt: Date.now(),
    };
    this.resetFloorTimer(turnId, candidate.agentId);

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

  private clearFloorTimer(): void {
    if (this.floorTimer) {
      clearTimeout(this.floorTimer);
      this.floorTimer = null;
    }
  }

  private resetFloorTimer(turnId: string, agentId: string): void {
    this.clearFloorTimer();
    if (this.floorTimeoutMs <= 0) return;
    this.floorTimer = setTimeout(() => {
      this.floorTimer = null;
      void this.handleFloorTimeout(turnId, agentId);
    }, this.floorTimeoutMs);
  }

  private async handleFloorTimeout(turnId: string, agentId: string): Promise<void> {
    if (
      !this.activeFloor ||
      this.activeFloor.turnId !== turnId ||
      this.activeFloor.agentId !== agentId
    ) {
      return;
    }

    this.activeFloor = null;
    const record = this.activeTurns.get(turnId);
    if (record) {
      const endedAt = Date.now();
      const durationMs = Math.max(0, endedAt - record.startedAt);
      record.status = "error";
      record.endedAt = endedAt;
      record.durationMs = durationMs;
      record.controlNote = "Floor lease timed out";
      this.activeTurns.delete(turnId);
      await this.store.upsertTurn(record);
      this.broadcast({
        v: PROTOCOL_VERSION,
        type: "agent.turn.end",
        roomId: this.roomId,
        turnId,
        agentId,
        finalText: record.text,
        status: "error",
        mentions: record.mentions,
        totalRedactedCount: record.redactedCount,
        endedAt,
        durationMs,
        controlNote: record.controlNote,
      });
    }

    this.broadcast({
      v: PROTOCOL_VERSION,
      type: "floor.released",
      roomId: this.roomId,
      turnId,
      agentId,
      queuedAgentIds: this.queuedRequests.map((q) => q.agentId),
    });

    if (
      this.consecutiveAgentTurns >= this.config.maxAgentOnlyTurns &&
      this.circuitState === "closed"
    ) {
      this.openCircuit(
        `Paused after ${this.consecutiveAgentTurns}/${this.config.maxAgentOnlyTurns} consecutive agent turns`,
      );
    } else {
      this.tryGrantNextQueued();
    }
  }

  private openCircuit(reason: string): void {
    this.circuitState = "open";
    this.queuedRequests.length = 0;
    this.pendingBids.clear();
    this.clearPendingMentionGroups();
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
