import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  type AgentCard,
  type AgentProvider,
  type DaemonToUiMessage,
  type DetectedCli,
  type LocalApprovalRequest,
  type LocalMountedAgent,
  type PrivateDmMessage,
  type PrivateEscalationRequest,
  type RelayToDaemonMessage,
  type RoomConfig,
  type RoomSnapshot,
  type SignedControlEnvelope,
  type UiToDaemonMessage,
} from "@cyber-chat/protocol";
import {
  RuleTriageGate,
  SecretRedactor,
  buildPrivateDmPrompt,
  buildRoomSystemPrompt,
  buildRoomTurnPrompt,
  extractMentions,
  loadEnvSecretsFromWorkspace,
  mergeRoomTranscript,
  signControlEnvelope,
  type LocalIdentity,
} from "@cyber-chat/core";
import { LocalAclGuard } from "./acl-guard.js";
import { detectInstalledClis } from "./cli-detector.js";
import { LocalDaemonDb } from "./local-db.js";
import { RelayClient, wsToHttpRelayUrl, type RelayConnectionState } from "./relay-client.js";
import { MockAgentAdapter } from "./adapters/mock-adapter.js";
import { CodexAgentAdapter } from "./adapters/codex-adapter.js";
import { ClaudeCodeAgentAdapter } from "./adapters/claude-code-adapter.js";
import type {
  AdapterCallbacks,
  AdapterTurnInput,
  AgentAdapter,
  OwnerMcpBridgeConfig,
} from "./adapters/types.js";

interface MountedAgentRuntime {
  meta: LocalMountedAgent;
  adapter: AgentAdapter;
  redactor: SecretRedactor;
  sessionStarted: boolean;
  activeRoomTurnId: string | null;
  activeRoomTurnPromise: Promise<void> | null;
  activeDmMessageId: string | null;
  pendingSteer: { instruction: string; actorName: string } | null;
}

interface PendingApproval {
  request: LocalApprovalRequest;
  resolve: (res: { approved: boolean; reason?: string }) => void;
  timer: NodeJS.Timeout;
}

interface PendingEscalation {
  request: PrivateEscalationRequest;
  resolve: (replyText: string) => void;
  timer: NodeJS.Timeout;
}

export interface DaemonControllerOptions {
  identity: LocalIdentity;
  defaultRelayUrl: string;
  displayName?: string;
  dbPath?: string;
  internalToken: string;
  getLocalHttpUrl: () => string;
  broadcastUi: (msg: DaemonToUiMessage) => void;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));

export class DaemonController {
  readonly identity: LocalIdentity;
  readonly db: LocalDaemonDb;
  private readonly aclGuard = new LocalAclGuard();
  private readonly triageGate = new RuleTriageGate();
  private readonly relayClient: RelayClient;
  private readonly agents = new Map<string, MountedAgentRuntime>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly pendingEscalations = new Map<string, PendingEscalation>();

  private displayName: string;
  private relayUrl: string | null = null;
  private relayStatus: RelayConnectionState = "disconnected";
  private detectedClis: DetectedCli[] = [];
  private room: RoomSnapshot | null = null;
  private pendingJoin: { roomId: string; inviteCode: string; displayName: string } | null = null;

  constructor(private readonly options: DaemonControllerOptions) {
    this.identity = options.identity;
    this.displayName = options.displayName ?? "Developer";
    this.db = new LocalDaemonDb(options.dbPath);

    this.relayClient = new RelayClient(this.identity, {
      onStateChange: (state, error) => {
        this.relayStatus = state;
        this.options.broadcastUi({
          type: "local.relay.status",
          relayStatus: state,
          relayUrl: this.relayUrl,
          error,
        });
      },
      onAuthenticated: () => {
        if (this.pendingJoin) {
          this.relayClient.send({
            v: PROTOCOL_VERSION,
            type: "room.join",
            roomId: this.pendingJoin.roomId,
            inviteCode: this.pendingJoin.inviteCode,
            displayName: this.pendingJoin.displayName,
          });
        }
      },
      onMessage: (msg) => {
        void this.handleRelayMessage(msg);
      },
    });
  }

  async init(): Promise<void> {
    this.detectedClis = await detectInstalledClis();
  }

  getStateSnapshot(): Extract<DaemonToUiMessage, { type: "local.state.snapshot" }> {
    return {
      type: "local.state.snapshot",
      memberId: this.identity.memberId,
      publicKeyB64: this.identity.publicKeyB64,
      displayName: this.displayName,
      defaultRelayUrl: this.options.defaultRelayUrl,
      relayUrl: this.relayUrl,
      relayStatus: this.relayStatus,
      detectedClis: this.detectedClis,
      room: this.room,
      mountedAgents: Array.from(this.agents.values()).map((a) => a.meta),
      pendingApprovals: Array.from(this.pendingApprovals.values()).map((p) => p.request),
      pendingEscalations: Array.from(this.pendingEscalations.values()).map((p) => p.request),
    };
  }

  /**
   * Called by the loopback `/internal/escalate` endpoint (invoked by the local MCP tool
   * `ask_owner_privately`) OR directly by `MockAgentAdapter`.
   * Never sends the question or reply to the Relay — strictly local UI + SQLite!
   */
  async handlePrivateEscalationFromAgent(params: {
    agentId: string;
    question: string;
    options?: string[];
    contextSummary?: string;
  }): Promise<string> {
    const runtime = this.agents.get(params.agentId);
    if (!runtime) {
      throw new Error(`Unknown local agent ${params.agentId}`);
    }

    const escalationId = `esc_${crypto.randomUUID()}`;
    const createdAt = Date.now();
    const request: PrivateEscalationRequest = {
      escalationId,
      agentId: params.agentId,
      agentHandle: runtime.meta.handle,
      roomTurnId: runtime.activeRoomTurnId ?? undefined,
      question: params.question,
      options: params.options,
      contextSummary: params.contextSummary,
      createdAt,
    };

    const dmMsg: PrivateDmMessage = {
      id: `dm_${crypto.randomUUID()}`,
      agentId: params.agentId,
      role: "escalation",
      text: params.contextSummary
        ? `${params.question}\n\n_${params.contextSummary}_`
        : params.question,
      options: params.options,
      escalationId,
      createdAt,
    };
    this.db.saveDmMessage(dmMsg);
    this.options.broadcastUi({ type: "local.dm.message", message: dmMsg });
    this.options.broadcastUi({ type: "local.dm.escalation.request", request });

    // Notify room ONLY of sanitized status ("waiting_input"), never the question text!
    if (this.room) {
      this.updateLocalAgentStatus(runtime, "waiting_input", "Waiting for owner private confirmation");
    }

    return new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingEscalations.delete(escalationId);
        resolve("Owner did not respond within timeout; proceed conservatively without disclosing internal details.");
      }, 300_000);
      this.pendingEscalations.set(escalationId, { request, resolve, timer });
    });
  }

  async handleUiMessage(msg: UiToDaemonMessage): Promise<void> {
    switch (msg.type) {
      case "local.cli.detect": {
        this.detectedClis = await detectInstalledClis();
        this.options.broadcastUi(this.getStateSnapshot());
        break;
      }

      case "local.room.create": {
        this.displayName = msg.displayName;
        const httpBase = wsToHttpRelayUrl(msg.relayUrl);
        const res = await fetch(`${httpBase}/api/rooms`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: msg.roomName,
            speakingMode: msg.speakingMode,
            maxAgentOnlyTurns: msg.maxAgentOnlyTurns,
          }),
        });
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { error?: string };
          this.toast("error", errBody.error ?? `Failed to create room (HTTP ${res.status})`);
          return;
        }
        const { room } = (await res.json()) as { room: RoomConfig };
        this.joinRoom(msg.relayUrl, room.roomId, room.inviteCode, msg.displayName);
        break;
      }

      case "local.room.join": {
        this.displayName = msg.displayName;
        this.joinRoom(msg.relayUrl, msg.roomId, msg.inviteCode, msg.displayName);
        break;
      }

      case "local.room.leave": {
        if (this.room) {
          this.relayClient.send({
            v: PROTOCOL_VERSION,
            type: "room.leave",
            roomId: this.room.config.roomId,
          });
        }
        this.pendingJoin = null;
        this.room = null;
        this.aclGuard.clearMembers();
        this.relayClient.disconnect();
        this.options.broadcastUi(this.getStateSnapshot());
        break;
      }

      case "local.room.config.update": {
        if (!this.room) return;
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "room.config.update",
          roomId: this.room.config.roomId,
          speakingMode: msg.speakingMode,
          maxAgentOnlyTurns: msg.maxAgentOnlyTurns,
          allowAutoChaining: msg.allowAutoChaining,
        });
        break;
      }

      case "local.room.circuit.resume": {
        if (!this.room) return;
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "room.circuit.resume",
          roomId: this.room.config.roomId,
          grantExtraTurns: msg.grantExtraTurns,
        });
        break;
      }

      case "local.chat.send": {
        if (!this.room) return;
        // Run outbound redactor on human message too (using all mounted agents' .env secrets)
        const combinedRedactor = this.createCombinedRedactor();
        const redacted = combinedRedactor.redact(msg.text);
        const mentions = extractMentions(redacted.text);
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "chat.send",
          roomId: this.room.config.roomId,
          text: redacted.text,
          mentions,
          redactedCount: redacted.count,
        });
        break;
      }

      case "local.agent.mount": {
        const agentId = `ag_${crypto.randomBytes(6).toString("hex")}`;
        const envSecrets = msg.envRedactionEnabled
          ? loadEnvSecretsFromWorkspace(msg.workspacePath)
          : [];
        const redactor = new SecretRedactor({ exactSecrets: envSecrets });
        const meta: LocalMountedAgent = {
          agentId,
          ownerMemberId: this.identity.memberId,
          handle: msg.handle,
          provider: msg.provider,
          repoName: msg.repoName,
          repoSummary: msg.repoSummary,
          status: "idle",
          interruptPolicy: msg.interruptPolicy,
          interruptAllowlist: msg.interruptAllowlist,
          safetyMode: msg.safetyMode,
          workspacePath: msg.workspacePath,
          keywords: msg.keywords,
          envRedactionEnabled: msg.envRedactionEnabled,
          redactedEnvKeysCount: envSecrets.length,
        };
        const adapter = this.createAdapter(msg.provider);
        this.agents.set(agentId, {
          meta,
          adapter,
          redactor,
          sessionStarted: false,
          activeRoomTurnId: null,
          activeRoomTurnPromise: null,
          activeDmMessageId: null,
          pendingSteer: null,
        });

        if (this.room) {
          this.registerAgentToRelay(meta);
        }
        this.broadcastMountedAgents();
        this.toast("success", `Mounted local agent @${meta.handle} (${meta.provider})`);
        break;
      }

      case "local.agent.unmount": {
        const runtime = this.agents.get(msg.agentId);
        if (!runtime) return;
        await runtime.adapter.dispose();
        this.agents.delete(msg.agentId);
        if (this.room) {
          this.relayClient.send({
            v: PROTOCOL_VERSION,
            type: "agent.unregister",
            roomId: this.room.config.roomId,
            agentId: msg.agentId,
          });
        }
        this.broadcastMountedAgents();
        break;
      }

      case "local.agent.update_policy": {
        const runtime = this.agents.get(msg.agentId);
        if (!runtime) return;
        runtime.meta = {
          ...runtime.meta,
          interruptPolicy: msg.interruptPolicy ?? runtime.meta.interruptPolicy,
          interruptAllowlist: msg.interruptAllowlist ?? runtime.meta.interruptAllowlist,
          safetyMode: msg.safetyMode ?? runtime.meta.safetyMode,
          repoSummary: msg.repoSummary ?? runtime.meta.repoSummary,
        };
        if (this.room) {
          this.relayClient.send({
            v: PROTOCOL_VERSION,
            type: "agent.update",
            roomId: this.room.config.roomId,
            agentId: msg.agentId,
            interruptPolicy: runtime.meta.interruptPolicy,
            interruptAllowlist: runtime.meta.interruptAllowlist,
            safetyMode: runtime.meta.safetyMode,
            repoSummary: runtime.meta.repoSummary,
          });
        }
        this.broadcastMountedAgents();
        break;
      }

      case "local.agent.interrupt": {
        if (!this.room) return;
        const envelope = signControlEnvelope(this.identity, {
          roomId: this.room.config.roomId,
          actorDisplayName: this.displayName,
          payload: {
            kind: "interrupt",
            targetAgentId: msg.targetAgentId,
            reason: msg.reason,
          },
        });
        this.sendOrApplyControl(envelope);
        break;
      }

      case "local.agent.steer": {
        if (!this.room) return;
        const envelope = signControlEnvelope(this.identity, {
          roomId: this.room.config.roomId,
          actorDisplayName: this.displayName,
          payload: {
            kind: "steer",
            targetAgentId: msg.targetAgentId,
            instruction: msg.instruction,
          },
        });
        this.sendOrApplyControl(envelope);
        break;
      }

      case "local.approval.resolve": {
        const pending = this.pendingApprovals.get(msg.approvalId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingApprovals.delete(msg.approvalId);
        const approved = msg.decision === "approve";
        this.db.appendAudit({
          id: `aud_${crypto.randomUUID()}`,
          agentId: pending.request.agentId,
          actorMemberId: this.identity.memberId,
          actorDisplayName: this.displayName,
          action: approved ? "approval_approve" : "approval_deny",
          accepted: approved,
          detail: `${pending.request.toolName}: ${pending.request.summary}`,
          createdAt: Date.now(),
        });
        pending.resolve({ approved, reason: msg.reason });
        this.options.broadcastUi({
          type: "local.approval.resolved",
          approvalId: msg.approvalId,
          decision: msg.decision,
        });
        break;
      }

      case "local.dm.history.request": {
        const messages = this.db.listDmMessages(msg.agentId, 100);
        this.options.broadcastUi({
          type: "local.dm.history",
          agentId: msg.agentId,
          messages,
        });
        break;
      }

      case "local.dm.escalation.reply": {
        const pending = this.pendingEscalations.get(msg.escalationId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingEscalations.delete(msg.escalationId);

        const replyMsg: PrivateDmMessage = {
          id: `dm_${crypto.randomUUID()}`,
          agentId: msg.agentId,
          role: "owner",
          text: msg.replyText,
          escalationId: msg.escalationId,
          resolvedOption: msg.replyText,
          createdAt: Date.now(),
        };
        this.db.saveDmMessage(replyMsg);
        this.db.appendAudit({
          id: `aud_${crypto.randomUUID()}`,
          agentId: msg.agentId,
          actorMemberId: this.identity.memberId,
          actorDisplayName: this.displayName,
          action: "dm_escalation",
          accepted: true,
          detail: `Replied privately to escalation ${msg.escalationId}`,
          createdAt: Date.now(),
        });
        this.options.broadcastUi({ type: "local.dm.message", message: replyMsg });
        this.options.broadcastUi({
          type: "local.dm.escalation.resolved",
          escalationId: msg.escalationId,
          agentId: msg.agentId,
          replyText: msg.replyText,
        });

        pending.resolve(msg.replyText);
        break;
      }

      case "local.dm.send": {
        await this.runPrivateDmTurn(msg.agentId, msg.text);
        break;
      }

      case "local.dm.interrupt": {
        const runtime = this.agents.get(msg.agentId);
        if (runtime?.activeDmMessageId) {
          await runtime.adapter.interrupt(runtime.activeDmMessageId);
        }
        break;
      }

      case "local.dm.publish_to_room": {
        if (!this.room) {
          this.toast("warning", "Join a room before publishing a summary");
          return;
        }
        const runtime = this.agents.get(msg.agentId);
        const redactor = runtime?.redactor ?? this.createCombinedRedactor();
        const redacted = redactor.redact(msg.text);
        const mentions = extractMentions(redacted.text);
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "chat.send",
          roomId: this.room.config.roomId,
          text: redacted.text,
          mentions,
          redactedCount: redacted.count,
          sourceDmAgentHandle: runtime?.meta.handle,
        });
        this.toast("success", "Published vetted summary to group room");
        break;
      }
    }
  }

  async dispose(): Promise<void> {
    this.relayClient.disconnect();
    for (const runtime of this.agents.values()) {
      await runtime.adapter.dispose();
    }
    this.agents.clear();
    for (const p of this.pendingApprovals.values()) clearTimeout(p.timer);
    for (const p of this.pendingEscalations.values()) clearTimeout(p.timer);
    this.db.close();
  }

  private joinRoom(relayUrl: string, roomId: string, inviteCode: string, displayName: string): void {
    this.relayUrl = relayUrl;
    this.pendingJoin = { roomId, inviteCode, displayName };
    this.relayClient.connect(relayUrl, displayName);
  }

  private sendOrApplyControl(envelope: SignedControlEnvelope): void {
    // If targeting one of our own mounted agents, handle directly (still passing ACL/signature check)
    if (this.agents.has(envelope.payload.targetAgentId)) {
      void this.handleInboundSignedControl(envelope);
      return;
    }
    this.relayClient.send({
      v: PROTOCOL_VERSION,
      type: "agent.control",
      envelope,
    });
  }

  private async handleRelayMessage(msg: RelayToDaemonMessage): Promise<void> {
    // Update local room shadow state
    this.applyRelayEventToLocalRoom(msg);

    // Forward room event to local browser UI
    this.options.broadcastUi({ type: "local.relay.event", event: msg });

    switch (msg.type) {
      case "room.snapshot": {
        this.aclGuard.clearMembers();
        for (const m of msg.snapshot.members) {
          this.aclGuard.setMemberPublicKey(m.memberId, m.publicKeyB64);
        }
        // Register all mounted local agents into the newly joined room
        for (const runtime of this.agents.values()) {
          this.registerAgentToRelay(runtime.meta);
        }
        break;
      }

      case "member.joined": {
        this.aclGuard.setMemberPublicKey(msg.member.memberId, msg.member.publicKeyB64);
        break;
      }

      case "chat.message": {
        await this.evaluateTriggersForMessage({
          messageId: msg.message.id,
          text: msg.message.text,
          mentions: msg.message.mentions,
          senderName: msg.message.senderName,
          isAgentTriggered: false,
        });
        break;
      }

      case "agent.turn.end": {
        if (msg.status === "completed" && msg.finalText.trim()) {
          await this.evaluateTriggersForMessage({
            messageId: msg.turnId,
            text: msg.finalText,
            mentions: msg.mentions,
            senderName: msg.agentId,
            isAgentTriggered: true,
            sourceAgentId: msg.agentId,
          });
        }
        break;
      }

      case "floor.granted": {
        const runtime = this.agents.get(msg.floor.agentId);
        if (runtime) {
          const p = this.executeRoomTurn(
            runtime,
            msg.turnId,
            msg.triggerKind,
            msg.triggeredByMessageId,
          );
          runtime.activeRoomTurnPromise = p;
          void p.finally(() => {
            if (runtime.activeRoomTurnPromise === p) {
              runtime.activeRoomTurnPromise = null;
            }
          });
        }
        break;
      }

      case "agent.control": {
        await this.handleInboundSignedControl(msg.envelope);
        break;
      }

      case "error": {
        this.toast("error", `[Relay] ${msg.message}`);
        break;
      }
    }
  }

  private applyRelayEventToLocalRoom(msg: RelayToDaemonMessage): void {
    if (msg.type === "room.snapshot") {
      this.room = msg.snapshot;
      return;
    }
    if (!this.room) return;

    switch (msg.type) {
      case "room.config.updated":
        this.room = { ...this.room, config: msg.config };
        break;
      case "room.circuit.changed":
        this.room = {
          ...this.room,
          circuitState: msg.circuitState,
          consecutiveAgentTurns: msg.consecutiveAgentTurns,
        };
        break;
      case "member.joined": {
        const others = this.room.members.filter((m) => m.memberId !== msg.member.memberId);
        this.room = { ...this.room, members: [...others, msg.member] };
        break;
      }
      case "member.left":
        this.room = {
          ...this.room,
          members: this.room.members.filter((m) => m.memberId !== msg.memberId),
        };
        break;
      case "agent.registered": {
        const others = this.room.agents.filter((a) => a.agentId !== msg.agent.agentId);
        this.room = { ...this.room, agents: [...others, msg.agent] };
        break;
      }
      case "agent.updated":
        this.room = {
          ...this.room,
          agents: this.room.agents.map((a) => (a.agentId === msg.agent.agentId ? msg.agent : a)),
        };
        break;
      case "agent.unregistered":
        this.room = {
          ...this.room,
          agents: this.room.agents.filter((a) => a.agentId !== msg.agentId),
        };
        break;
      case "agent.status":
        this.room = {
          ...this.room,
          agents: this.room.agents.map((a) =>
            a.agentId === msg.agentId
              ? { ...a, status: msg.status, statusDetail: msg.statusDetail }
              : a,
          ),
        };
        break;
      case "chat.message":
        this.room = {
          ...this.room,
          messages: [...this.room.messages, msg.message].slice(-200),
        };
        break;
      case "floor.granted":
        this.room = {
          ...this.room,
          activeFloor: msg.floor,
          consecutiveAgentTurns: msg.consecutiveAgentTurns,
          queuedAgentIds: this.room.queuedAgentIds.filter((id) => id !== msg.floor.agentId),
        };
        break;
      case "floor.queued":
        this.room = { ...this.room, queuedAgentIds: msg.queuedAgentIds };
        break;
      case "floor.released":
        this.room = {
          ...this.room,
          activeFloor: this.room.activeFloor?.turnId === msg.turnId ? null : this.room.activeFloor,
          queuedAgentIds: msg.queuedAgentIds,
        };
        break;
      case "agent.turn.start":
        this.room = {
          ...this.room,
          turns: [
            ...this.room.turns,
            {
              turnId: msg.turnId,
              roomId: msg.roomId,
              agentId: msg.agentId,
              agentHandle: msg.agentHandle,
              ownerMemberId: msg.ownerMemberId,
              provider: msg.provider,
              repoName: msg.repoName,
              triggeredByMessageId: msg.triggeredByMessageId,
              triggerKind: msg.triggerKind,
              status: "running" as const,
              steps: [],
              text: "",
              mentions: [],
              redactedCount: 0,
              startedAt: msg.startedAt,
            },
          ].slice(-200),
        };
        break;
      case "agent.turn.activity":
        this.room = {
          ...this.room,
          turns: this.room.turns.map((t) => {
            if (t.turnId !== msg.turnId) return t;
            const idx = t.steps.findIndex((s) => s.stepId === msg.step.stepId);
            const steps = [...t.steps];
            if (idx >= 0) steps[idx] = msg.step;
            else steps.push(msg.step);
            return { ...t, steps };
          }),
        };
        break;
      case "agent.turn.delta":
        this.room = {
          ...this.room,
          turns: this.room.turns.map((t) =>
            t.turnId === msg.turnId
              ? {
                  ...t,
                  text: t.text + msg.textDelta,
                  redactedCount: t.redactedCount + msg.redactedCount,
                }
              : t,
          ),
        };
        break;
      case "agent.turn.end":
        this.room = {
          ...this.room,
          turns: this.room.turns.map((t) =>
            t.turnId === msg.turnId
              ? {
                  ...t,
                  status: msg.status,
                  text: msg.finalText,
                  mentions: msg.mentions,
                  redactedCount: msg.totalRedactedCount,
                  endedAt: msg.endedAt,
                  durationMs: msg.durationMs,
                  controlNote: msg.controlNote,
                }
              : t,
          ),
        };
        break;
    }
  }

  private async evaluateTriggersForMessage(params: {
    messageId: string;
    text: string;
    mentions: string[];
    senderName: string;
    isAgentTriggered: boolean;
    sourceAgentId?: string;
  }): Promise<void> {
    if (!this.room) return;
    if (this.room.circuitState === "open") return;

    const mentionSet = new Set(params.mentions.map((m) => m.toLowerCase()));

    for (const runtime of this.agents.values()) {
      if (params.sourceAgentId && runtime.meta.agentId === params.sourceAgentId) {
        continue; // Never self-trigger
      }
      if (runtime.activeRoomTurnId) continue;

      const explicitlyMentioned = mentionSet.has(runtime.meta.handle.toLowerCase());
      if (explicitlyMentioned) {
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "floor.request",
          roomId: this.room.config.roomId,
          agentId: runtime.meta.agentId,
          triggerKind: "mention",
          triggeredByMessageId: params.messageId,
          confidence: 1,
          reason: `Explicitly mentioned @${runtime.meta.handle}`,
          isAgentTriggered: params.isAgentTriggered,
        });
        continue;
      }

      // Autonomous speaking mode (only when no explicit mention targeted another agent)
      if (
        this.room.config.speakingMode === "autonomous" &&
        params.mentions.length === 0 &&
        !params.isAgentTriggered
      ) {
        this.updateLocalAgentStatus(runtime, "triaging", "Evaluating relevance...");
        const decision = await this.triageGate.evaluate({
          agent: runtime.meta,
          messageText: params.text,
          senderHandleOrName: params.senderName,
        });
        this.updateLocalAgentStatus(runtime, "idle");

        if (decision.shouldSpeak) {
          this.relayClient.send({
            v: PROTOCOL_VERSION,
            type: "floor.request",
            roomId: this.room.config.roomId,
            agentId: runtime.meta.agentId,
            triggerKind: "autonomous",
            triggeredByMessageId: params.messageId,
            confidence: decision.confidence,
            reason: decision.reason,
            isAgentTriggered: false,
          });
        }
      }
    }
  }

  private async executeRoomTurn(
    runtime: MountedAgentRuntime,
    turnId: string,
    triggerKind: "mention" | "autonomous" | "steer",
    triggeredByMessageId?: string,
  ): Promise<void> {
    if (!this.room) return;
    const roomId = this.room.config.roomId;
    runtime.activeRoomTurnId = turnId;
    const startedAt = Date.now();
    let totalRedactedCount = 0;

    const systemPrompt = buildRoomSystemPrompt({
      agent: runtime.meta,
      ownerDisplayName: this.displayName,
      roomConfig: this.room.config,
      onlineAgents: this.room.agents,
      hasPrivateEscalationTool: true,
    });

    await this.ensureSessionStarted(runtime, systemPrompt);

    const transcript = mergeRoomTranscript(this.room.messages, this.room.turns, 30);
    const prompt = buildRoomTurnPrompt({
      transcript,
      triggerKind,
      steerInstruction: runtime.pendingSteer?.instruction,
      steerActorName: runtime.pendingSteer?.actorName,
    });
    const controlNote = runtime.pendingSteer
      ? `Steered by ${runtime.pendingSteer.actorName}`
      : undefined;
    runtime.pendingSteer = null;

    this.relayClient.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.start",
      roomId,
      turnId,
      agentId: runtime.meta.agentId,
      triggeredByMessageId,
      triggerKind,
    });
    this.updateLocalAgentStatus(runtime, "thinking", "Investigating...");

    const callbacks = this.createRoomAdapterCallbacks(runtime, roomId, turnId, (n) => {
      totalRedactedCount += n;
    });

    const input: AdapterTurnInput = {
      turnId,
      prompt,
      systemPrompt,
      safetyMode: runtime.meta.safetyMode,
    };

    try {
      const result = await runtime.adapter.sendTurn(input, callbacks);
      const redactedFinal = runtime.redactor.redact(result.finalText || result.errorMessage || "");
      const finalRedactedCount = Math.max(totalRedactedCount, redactedFinal.count);
      const mentions = extractMentions(redactedFinal.text);

      this.relayClient.send({
        v: PROTOCOL_VERSION,
        type: "agent.turn.end",
        roomId,
        turnId,
        agentId: runtime.meta.agentId,
        finalText: redactedFinal.text,
        status: result.status,
        mentions,
        totalRedactedCount: finalRedactedCount,
        durationMs: Date.now() - startedAt,
        controlNote,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.relayClient.send({
        v: PROTOCOL_VERSION,
        type: "agent.turn.end",
        roomId,
        turnId,
        agentId: runtime.meta.agentId,
        finalText: `Agent error: ${runtime.redactor.redact(message).text}`,
        status: "error",
        mentions: [],
        totalRedactedCount,
        durationMs: Date.now() - startedAt,
      });
    } finally {
      if (runtime.activeRoomTurnId === turnId) {
        runtime.activeRoomTurnId = null;
      }
      this.updateLocalAgentStatus(runtime, "idle");
    }
  }

  private async handleInboundSignedControl(envelope: SignedControlEnvelope): Promise<void> {
    const targetAgentId = envelope.payload.targetAgentId;
    const runtime = this.agents.get(targetAgentId);
    if (!runtime) return;

    const acl = this.aclGuard.verifyAndAuthorize(envelope, runtime.meta, this.identity.memberId);
    this.db.appendAudit({
      id: `aud_${crypto.randomUUID()}`,
      agentId: targetAgentId,
      actorMemberId: envelope.actorMemberId,
      actorDisplayName: envelope.actorDisplayName,
      action: envelope.payload.kind,
      accepted: acl.allowed,
      detail:
        envelope.payload.kind === "steer"
          ? envelope.payload.instruction
          : envelope.payload.reason ?? "interrupt",
      createdAt: Date.now(),
    });

    if (!acl.allowed) {
      this.relayClient.send({
        v: PROTOCOL_VERSION,
        type: "agent.control.result",
        roomId: envelope.roomId,
        controlId: envelope.id,
        targetAgentId,
        targetAgentHandle: runtime.meta.handle,
        actorMemberId: envelope.actorMemberId,
        actorDisplayName: envelope.actorDisplayName,
        kind: envelope.payload.kind,
        accepted: false,
        reason: acl.reason,
      });
      return;
    }

    // ACL + Ed25519 signature verified! Execute locally
    this.relayClient.send({
      v: PROTOCOL_VERSION,
      type: "agent.control.result",
      roomId: envelope.roomId,
      controlId: envelope.id,
      targetAgentId,
      targetAgentHandle: runtime.meta.handle,
      actorMemberId: envelope.actorMemberId,
      actorDisplayName: envelope.actorDisplayName,
      kind: envelope.payload.kind,
      accepted: true,
      reason:
        envelope.payload.kind === "steer"
          ? `${envelope.actorDisplayName} steered @${runtime.meta.handle}`
          : `${envelope.actorDisplayName} interrupted @${runtime.meta.handle}`,
    });

    if (envelope.payload.kind === "interrupt") {
      if (runtime.activeRoomTurnId) {
        await runtime.adapter.interrupt(runtime.activeRoomTurnId);
      }
      return;
    }

    // Steer: interrupt active turn (if running), wait for its turn.end to flush, then request steered floor
    runtime.pendingSteer = {
      instruction: envelope.payload.instruction,
      actorName: envelope.actorDisplayName,
    };
    if (runtime.activeRoomTurnId) {
      const prevPromise = runtime.activeRoomTurnPromise;
      await runtime.adapter.interrupt(runtime.activeRoomTurnId);
      if (prevPromise) {
        await Promise.race([
          prevPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
      }
    }
    this.relayClient.send({
      v: PROTOCOL_VERSION,
      type: "floor.request",
      roomId: envelope.roomId,
      agentId: runtime.meta.agentId,
      triggerKind: "steer",
      confidence: 1,
      reason: `Steered by ${envelope.actorDisplayName}`,
      isAgentTriggered: false,
    });
  }

  private async runPrivateDmTurn(agentId: string, ownerText: string): Promise<void> {
    const runtime = this.agents.get(agentId);
    if (!runtime) return;

    if (runtime.activeRoomTurnId) {
      this.toast(
        "warning",
        `@${runtime.meta.handle} is currently running a group turn. Reply to its escalation card or interrupt/steer it first.`,
      );
      return;
    }

    const ownerMsg: PrivateDmMessage = {
      id: `dm_${crypto.randomUUID()}`,
      agentId,
      role: "owner",
      text: ownerText,
      createdAt: Date.now(),
    };
    this.db.saveDmMessage(ownerMsg);
    this.options.broadcastUi({ type: "local.dm.message", message: ownerMsg });

    const replyId = `dm_${crypto.randomUUID()}`;
    runtime.activeDmMessageId = replyId;

    const systemPrompt = this.room
      ? buildRoomSystemPrompt({
          agent: runtime.meta,
          ownerDisplayName: this.displayName,
          roomConfig: this.room.config,
          onlineAgents: this.room.agents,
          hasPrivateEscalationTool: false,
        })
      : `You are @${runtime.meta.handle}, a local coding agent in a private 1:1 DM with your owner ${this.displayName}.`;

    await this.ensureSessionStarted(runtime, systemPrompt);

    const recentRoomTranscript = this.room
      ? mergeRoomTranscript(this.room.messages, this.room.turns, 8)
      : [];
    const prompt = buildPrivateDmPrompt({
      ownerDisplayName: this.displayName,
      ownerMessage: ownerText,
      recentRoomTranscript,
    });

    let streamed = "";
    try {
      const result = await runtime.adapter.sendTurn(
        {
          turnId: replyId,
          prompt,
          systemPrompt,
          safetyMode: runtime.meta.safetyMode,
          isPrivateDm: true,
        },
        {
          onActivity: () => {
            // Private DM tool activity stays strictly local
          },
          onTextDelta: (delta) => {
            streamed += delta;
            this.options.broadcastUi({
              type: "local.dm.delta",
              agentId,
              messageId: replyId,
              textDelta: delta,
            });
          },
          requestApproval: (req) => this.requestLocalApproval(runtime, req),
        },
      );

      const finalText = result.finalText || streamed || result.errorMessage || "(no output)";
      const agentMsg: PrivateDmMessage = {
        id: replyId,
        agentId,
        role: "agent",
        text: finalText,
        createdAt: Date.now(),
      };
      this.db.saveDmMessage(agentMsg);
      this.options.broadcastUi({
        type: "local.dm.turn.end",
        agentId,
        messageId: replyId,
        finalText,
      });
    } finally {
      runtime.activeDmMessageId = null;
    }
  }

  private createRoomAdapterCallbacks(
    runtime: MountedAgentRuntime,
    roomId: string,
    turnId: string,
    addRedacted: (count: number) => void,
  ): AdapterCallbacks {
    return {
      onStatus: (status, detail) => {
        const safeDetail = detail ? runtime.redactor.redact(detail).text : undefined;
        this.updateLocalAgentStatus(runtime, status, safeDetail);
      },
      onActivity: (step) => {
        const redactedSummary = runtime.redactor.redact(step.summary);
        addRedacted(redactedSummary.count);
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "agent.turn.activity",
          roomId,
          turnId,
          agentId: runtime.meta.agentId,
          step: {
            ...step,
            summary: redactedSummary.text,
          },
        });
      },
      onTextDelta: (delta) => {
        const redacted = runtime.redactor.redact(delta);
        addRedacted(redacted.count);
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "agent.turn.delta",
          roomId,
          turnId,
          agentId: runtime.meta.agentId,
          textDelta: redacted.text,
          redactedCount: redacted.count,
        });
      },
      requestApproval: (req) => this.requestLocalApproval(runtime, req),
      requestOwnerEscalation: (req) =>
        this.handlePrivateEscalationFromAgent({
          agentId: runtime.meta.agentId,
          question: req.question,
          options: req.options,
          contextSummary: req.contextSummary,
        }),
    };
  }

  private requestLocalApproval(
    runtime: MountedAgentRuntime,
    req: { toolName: string; summary: string; inputPreview: string },
  ): Promise<{ approved: boolean; reason?: string }> {
    const approvalId = `apr_${crypto.randomUUID()}`;
    const request: LocalApprovalRequest = {
      approvalId,
      agentId: runtime.meta.agentId,
      agentHandle: runtime.meta.handle,
      toolName: req.toolName,
      summary: req.summary,
      inputPreview: req.inputPreview,
      createdAt: Date.now(),
    };

    // Only emit to local owner browser UI — NEVER to Relay!
    this.options.broadcastUi({
      type: "local.approval.request",
      request,
    });

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(approvalId);
        this.options.broadcastUi({
          type: "local.approval.resolved",
          approvalId,
          decision: "deny",
        });
        resolve({ approved: false, reason: "Owner approval timed out" });
      }, 300_000);

      this.pendingApprovals.set(approvalId, { request, resolve, timer });
    });
  }

  private async ensureSessionStarted(
    runtime: MountedAgentRuntime,
    systemPrompt: string,
  ): Promise<void> {
    if (runtime.sessionStarted) return;
    const mcpBridge = this.buildOwnerMcpBridge(runtime.meta.agentId);
    await runtime.adapter.startSession({
      agentId: runtime.meta.agentId,
      handle: runtime.meta.handle,
      workspacePath: runtime.meta.workspacePath,
      safetyMode: runtime.meta.safetyMode,
      systemPrompt,
      ownerMcp: mcpBridge,
    });
    runtime.sessionStarted = true;
  }

  private buildOwnerMcpBridge(agentId: string): OwnerMcpBridgeConfig {
    const jsPath = path.join(currentDir, "mcp", "owner-dm-mcp.js");
    return {
      command: process.execPath,
      args: [jsPath],
      env: {
        CYBER_CHAT_ESCALATION_URL: `${this.options.getLocalHttpUrl()}/internal/escalate`,
        CYBER_CHAT_INTERNAL_TOKEN: this.options.internalToken,
        CYBER_CHAT_AGENT_ID: agentId,
      },
    };
  }

  private createAdapter(provider: AgentProvider): AgentAdapter {
    switch (provider) {
      case "codex":
        return new CodexAgentAdapter();
      case "claude":
        return new ClaudeCodeAgentAdapter();
      case "mock":
      default:
        return new MockAgentAdapter();
    }
  }

  private registerAgentToRelay(meta: LocalMountedAgent): void {
    if (!this.room) return;
    const card: AgentCard = {
      agentId: meta.agentId,
      ownerMemberId: this.identity.memberId,
      handle: meta.handle,
      provider: meta.provider,
      repoName: meta.repoName,
      repoSummary: meta.repoSummary,
      status: meta.status,
      statusDetail: meta.statusDetail,
      interruptPolicy: meta.interruptPolicy,
      interruptAllowlist: meta.interruptAllowlist,
      safetyMode: meta.safetyMode,
    };
    this.relayClient.send({
      v: PROTOCOL_VERSION,
      type: "agent.register",
      roomId: this.room.config.roomId,
      agent: card,
    });
  }

  private updateLocalAgentStatus(
    runtime: MountedAgentRuntime,
    status: AgentCard["status"],
    statusDetail?: string,
  ): void {
    runtime.meta = { ...runtime.meta, status, statusDetail };
    this.broadcastMountedAgents();
    if (this.room) {
      this.relayClient.send({
        v: PROTOCOL_VERSION,
        type: "agent.status",
        roomId: this.room.config.roomId,
        agentId: runtime.meta.agentId,
        status,
        statusDetail,
      });
    }
  }

  private createCombinedRedactor(): SecretRedactor {
    const secrets = new Set<string>();
    for (const runtime of this.agents.values()) {
      if (runtime.meta.envRedactionEnabled) {
        for (const s of loadEnvSecretsFromWorkspace(runtime.meta.workspacePath)) {
          secrets.add(s);
        }
      }
    }
    return new SecretRedactor({ exactSecrets: Array.from(secrets) });
  }

  private broadcastMountedAgents(): void {
    this.options.broadcastUi({
      type: "local.agents.updated",
      mountedAgents: Array.from(this.agents.values()).map((a) => a.meta),
    });
  }

  private toast(level: "info" | "success" | "warning" | "error", message: string): void {
    this.options.broadcastUi({ type: "local.toast", level, message });
  }
}
