import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  PROTOCOL_VERSION,
  type AgentCard,
  type AgentProvider,
  type ChatAttachment,
  type DaemonToUiMessage,
  type DetectedCli,
  type DirectoryEntry,
  type LocalApprovalRequest,
  type LocalMountedAgent,
  type PrivateDmMessage,
  type PrivateEscalationRequest,
  type RelayToDaemonMessage,
  type RoomConfig,
  type RoomSnapshot,
  type SavedAgentPreset,
  type SignedControlEnvelope,
  type TurnActivityStep,
  type UiToDaemonMessage,
} from "@cyber-chat/protocol";
import {
  RuleTriageGate,
  SecretRedactor,
  StreamingSecretRedactor,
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
import {
  LocalAttachmentStore,
  MAX_LOCAL_ATTACHMENT_BYTES,
  classifyAttachmentKind,
  isSupportedVisionMime,
} from "./attachment-cache.js";
import { detectInstalledClis } from "./cli-detector.js";
import { LocalDaemonDb } from "./local-db.js";
import { RelayClient, wsToHttpRelayUrl, type RelayConnectionState } from "./relay-client.js";
import { MockAgentAdapter } from "./adapters/mock-adapter.js";
import { CodexAgentAdapter } from "./adapters/codex-adapter.js";
import { ClaudeCodeAgentAdapter } from "./adapters/claude-code-adapter.js";
import {
  isSensitiveFilePath,
  type AdapterCallbacks,
  type AdapterImageInput,
  type AdapterTurnInput,
  type AgentAdapter,
  type OwnerMcpBridgeConfig,
} from "./adapters/types.js";

interface TriggerEvalParams {
  messageId: string;
  text: string;
  mentions: string[];
  senderName: string;
  isAgentTriggered: boolean;
  sourceAgentId?: string;
}

interface MountedAgentRuntime {
  meta: LocalMountedAgent;
  adapter: AgentAdapter;
  redactor: SecretRedactor;
  sessionStarted: boolean;
  activeRoomTurnId: string | null;
  activeRoomTurnPromise: Promise<void> | null;
  activeRoomControlNote: string | null;
  activeDmMessageId: string | null;
  activeDmPromise: Promise<void> | null;
  deferredRoomTrigger: TriggerEvalParams | null;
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
  defaultRelayAccessToken?: string;
  displayName?: string;
  dbPath?: string;
  internalToken: string;
  autoJoin?: {
    relayUrl: string;
    roomId: string;
    inviteCode: string;
  };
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
  private readonly attachments: LocalAttachmentStore;

  private displayName: string;
  private relayUrl: string | null = null;
  private relayStatus: RelayConnectionState = "disconnected";
  private relayLatencyMs: number | null = null;
  private relayReconnectAttempt = 0;
  private relayError: string | undefined;
  private hasJoinedCurrentSession = false;
  private detectedClis: DetectedCli[] = [];
  private room: RoomSnapshot | null = null;
  private pendingJoin: { roomId: string; inviteCode: string; displayName: string } | null = null;

  constructor(private readonly options: DaemonControllerOptions) {
    this.identity = options.identity;
    this.db = new LocalDaemonDb(options.dbPath);
    this.attachments = new LocalAttachmentStore(options.dbPath);
    this.displayName =
      options.displayName ??
      this.db.getPreference("displayName") ??
      process.env.USER ??
      "Developer";

    this.relayClient = new RelayClient(this.identity, {
      onStateChange: (state, error, reconnectAttempt) => {
        this.relayStatus = state;
        this.relayError = error;
        if (reconnectAttempt !== undefined) {
          this.relayReconnectAttempt = reconnectAttempt;
        }
        if (state !== "connected") {
          this.relayLatencyMs = null;
        }
        this.options.broadcastUi({
          type: "local.relay.status",
          relayStatus: state,
          relayUrl: this.relayUrl,
          relayLatencyMs: this.relayLatencyMs,
          relayReconnectAttempt: this.relayReconnectAttempt,
          error,
        });
      },
      onLatency: (rttMs) => {
        this.relayLatencyMs = rttMs;
        this.options.broadcastUi({
          type: "local.relay.status",
          relayStatus: this.relayStatus,
          relayUrl: this.relayUrl,
          relayLatencyMs: rttMs,
          relayReconnectAttempt: this.relayReconnectAttempt,
          error: this.relayError,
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
    if (this.options.autoJoin) {
      this.joinRoom(
        this.options.autoJoin.relayUrl,
        this.options.autoJoin.roomId,
        this.options.autoJoin.inviteCode,
        this.displayName,
      );
    }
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
      relayLatencyMs: this.relayLatencyMs,
      relayReconnectAttempt: this.relayReconnectAttempt,
      ...(this.relayError ? { relayError: this.relayError } : {}),
      detectedClis: this.detectedClis,
      room: this.room,
      mountedAgents: Array.from(this.agents.values()).map((a) => a.meta),
      pendingApprovals: Array.from(this.pendingApprovals.values()).map((p) => p.request),
      pendingEscalations: Array.from(this.pendingEscalations.values()).map((p) => p.request),
      savedPresets: this.db.listAgentPresets(),
      recentRooms: this.db.listRecentRooms(),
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
        ? `${params.question}\n\n> ${params.contextSummary.replace(/\r?\n/g, "\n> ")}`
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

      case "local.relay.reconnect": {
        this.relayClient.reconnectNow();
        break;
      }

      case "local.room.create": {
        this.displayName = msg.displayName;
        this.db.setPreference("displayName", msg.displayName);
        const httpBase = wsToHttpRelayUrl(msg.relayUrl);
        const token = msg.relayAccessToken?.trim() || this.options.defaultRelayAccessToken?.trim();
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (token) {
          headers.authorization = `Bearer ${token}`;
        }
        const res = await fetch(`${httpBase}/api/rooms`, {
          method: "POST",
          headers,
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
        this.db.setPreference("displayName", msg.displayName);
        this.joinRoom(msg.relayUrl, msg.roomId, msg.inviteCode, msg.displayName);
        break;
      }

      case "local.room.leave": {
        for (const runtime of this.agents.values()) {
          if (runtime.activeRoomTurnId) {
            await runtime.adapter.interrupt(runtime.activeRoomTurnId).catch(() => {});
            runtime.activeRoomTurnId = null;
          }
          runtime.activeRoomControlNote = null;
          runtime.pendingSteer = null;
          runtime.deferredRoomTrigger = null;
          this.cancelPendingForAgent(runtime.meta.agentId, "Left room", true);
          runtime.meta = { ...runtime.meta, status: "idle", statusDetail: undefined };
        }
        if (this.room) {
          this.relayClient.send({
            v: PROTOCOL_VERSION,
            type: "room.leave",
            roomId: this.room.config.roomId,
          });
        }
        this.pendingJoin = null;
        this.hasJoinedCurrentSession = false;
        this.relayLatencyMs = null;
        this.relayReconnectAttempt = 0;
        this.relayError = undefined;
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
        if (this.relayStatus !== "connected") {
          this.toast("warning", "Relay is disconnected — waiting to reconnect before sending");
          return;
        }
        const attachments = msg.attachments ?? [];
        if (!msg.text.trim() && attachments.length === 0) return;
        // Run outbound redactor on human message too (using all mounted agents' .env secrets)
        const combinedRedactor = this.createCombinedRedactor();
        const redacted = combinedRedactor.redact(msg.text);
        const mentions = extractMentions(redacted.text);
        const attachmentRedacted = attachments.reduce((sum, a) => sum + (a.redactedCount ?? 0), 0);
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "chat.send",
          roomId: this.room.config.roomId,
          text: redacted.text,
          mentions,
          attachments,
          replyTo: msg.replyTo,
          redactedCount: redacted.count + attachmentRedacted,
          sourceDmAgentHandle: msg.sourceDmAgentHandle,
        });
        break;
      }

      case "local.agent.mount": {
        if (msg.provider === "acp") {
          this.toast("error", "ACP adapter is scheduled for Milestone 2 and not available yet.");
          return;
        }
        const workspacePath = this.expandWorkspacePath(msg.workspacePath);
        if (
          msg.provider !== "mock" &&
          (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory())
        ) {
          this.toast("error", `Workspace directory does not exist: ${workspacePath}`);
          return;
        }
        const cliInfo =
          this.detectedClis.find((c) => c.provider === msg.provider && c.available) ??
          this.detectedClis.find((c) => c.provider === msg.provider);
        const defaultVendor =
          msg.provider === "codex"
            ? "OpenAI"
            : msg.provider === "claude"
              ? "Anthropic"
              : "Built-in";
        const vendor = cliInfo?.vendor ?? defaultVendor;
        const model = msg.model?.trim() || cliInfo?.defaultModel;
        const reasoningEffort = msg.reasoningEffort?.trim() || cliInfo?.defaultEffort;

        const agentId = `ag_${crypto.randomBytes(6).toString("hex")}`;
        const envSecrets = msg.envRedactionEnabled
          ? loadEnvSecretsFromWorkspace(workspacePath)
          : [];
        const redactor = new SecretRedactor({ exactSecrets: envSecrets });
        const meta: LocalMountedAgent = {
          agentId,
          ownerMemberId: this.identity.memberId,
          handle: msg.handle,
          provider: msg.provider,
          vendor,
          model,
          reasoningEffort,
          repoName: msg.repoName,
          repoSummary: msg.repoSummary,
          status: "idle",
          interruptPolicy: msg.interruptPolicy,
          interruptAllowlist: msg.interruptAllowlist,
          safetyMode: msg.safetyMode,
          workspacePath,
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
          activeRoomControlNote: null,
          activeDmMessageId: null,
          activeDmPromise: null,
          deferredRoomTrigger: null,
          pendingSteer: null,
        });

        this.db.saveAgentPreset(this.buildPresetFromMeta(meta));
        this.options.broadcastUi({
          type: "local.presets.updated",
          savedPresets: this.db.listAgentPresets(),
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
        if (runtime.activeRoomTurnId) {
          await runtime.adapter.interrupt(runtime.activeRoomTurnId).catch(() => {});
          runtime.activeRoomTurnId = null;
        }
        if (runtime.activeDmMessageId) {
          await runtime.adapter.interrupt(runtime.activeDmMessageId).catch(() => {});
          runtime.activeDmMessageId = null;
        }
        runtime.deferredRoomTrigger = null;
        this.cancelPendingForAgent(msg.agentId, "Agent unmounted", false);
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
        this.db.saveAgentPreset(this.buildPresetFromMeta(runtime.meta));
        this.options.broadcastUi({
          type: "local.presets.updated",
          savedPresets: this.db.listAgentPresets(),
        });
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
        const runtime = this.agents.get(msg.agentId);
        if (runtime?.activeRoomTurnId) {
          this.updateLocalAgentStatus(runtime, "thinking", "Resuming with owner guidance...");
        }
        break;
      }

      case "local.dm.send": {
        await this.runPrivateDmTurn(msg.agentId, msg.text, msg.attachments);
        break;
      }

      case "local.dm.interrupt": {
        const runtime = this.agents.get(msg.agentId);
        if (runtime?.activeDmMessageId) {
          await runtime.adapter.interrupt(runtime.activeDmMessageId);
        }
        break;
      }

      case "local.redaction.preview": {
        const runtime = msg.agentId ? this.agents.get(msg.agentId) : undefined;
        const redactor = runtime?.redactor ?? this.createCombinedRedactor();
        const res = redactor.redact(msg.text);
        const mentions = extractMentions(res.text);
        this.options.broadcastUi({
          type: "local.redaction.preview.result",
          requestId: msg.requestId,
          redactedText: res.text,
          redactedCount: res.count,
          categories: res.categories,
          mentions,
        });
        break;
      }

      case "local.dm.summarize_for_group": {
        await this.runDmSummarizeForGroup(msg.requestId, msg.agentId, msg.sourceText);
        break;
      }

      case "local.preset.delete": {
        this.db.deleteAgentPreset(msg.presetId);
        this.options.broadcastUi({
          type: "local.presets.updated",
          savedPresets: this.db.listAgentPresets(),
        });
        break;
      }

      case "local.recent_room.delete": {
        this.db.deleteRecentRoom(msg.roomId);
        this.options.broadcastUi({
          type: "local.recent_rooms.updated",
          recentRooms: this.db.listRecentRooms(),
        });
        break;
      }

      case "local.fs.list_dirs": {
        this.options.broadcastUi(this.listLocalDirectories(msg.requestId, msg.targetPath));
        break;
      }

      case "local.fs.pick_dir": {
        void this.pickLocalDirectory(msg.requestId, msg.initialPath).then((res) =>
          this.options.broadcastUi(res),
        );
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
          attachments: [],
          redactedCount: redacted.count,
          sourceDmAgentHandle: runtime?.meta.handle,
        });
        this.toast("success", "Published vetted summary to group room");
        break;
      }
    }
  }

  async handleLocalAttachmentUpload(params: {
    scope: "room" | "dm";
    name: string;
    mimeType: string;
    data: Buffer;
  }): Promise<ChatAttachment> {
    if (params.data.length === 0 || params.data.length > MAX_LOCAL_ATTACHMENT_BYTES) {
      throw new Error(
        `Attachment size must be between 1 byte and ${Math.round(MAX_LOCAL_ATTACHMENT_BYTES / (1024 * 1024))} MB`,
      );
    }

    const safeName = path.basename(params.name.trim() || "attachment").slice(0, 200) || "attachment";
    const kind = classifyAttachmentKind(safeName, params.mimeType);

    if (params.scope === "dm") {
      const id = this.attachments.createNewId();
      const textPreview =
        kind === "text" ? params.data.toString("utf8").slice(0, 4000) : undefined;
      const meta: ChatAttachment = {
        id,
        kind,
        name: safeName,
        mimeType: params.mimeType || "application/octet-stream",
        sizeBytes: params.data.length,
        scope: "dm",
        redactedCount: 0,
        ...(textPreview !== undefined ? { textPreview } : {}),
      };
      this.attachments.put(meta, params.data);
      return meta;
    }

    if (!this.room || !this.relayUrl) {
      throw new Error("Join a room before uploading room attachments");
    }
    if (isSensitiveFilePath(params.name) || isSensitiveFilePath(safeName)) {
      throw new Error(
        `Refused to upload sensitive file "${safeName}" to group room. Use Private DM instead.`,
      );
    }

    let uploadData = params.data;
    let redactedCount = 0;
    let textPreview: string | undefined;
    if (kind === "text") {
      const rawText = params.data.toString("utf8");
      const redacted = this.createCombinedRedactor().redact(rawText);
      redactedCount = redacted.count;
      uploadData = Buffer.from(redacted.text, "utf8");
      textPreview = redacted.text.slice(0, 4000);
    }

    const httpBase = wsToHttpRelayUrl(this.relayUrl);
    const res = await fetch(
      `${httpBase}/api/rooms/${encodeURIComponent(this.room.config.roomId)}/attachments`,
      {
        method: "POST",
        headers: {
          "content-type": params.mimeType || "application/octet-stream",
          "x-room-invite-code": this.room.config.inviteCode,
          "x-file-name": encodeURIComponent(safeName),
          "x-attachment-kind": kind,
          "x-redacted-count": String(redactedCount),
        },
        body: new Uint8Array(uploadData),
      },
    );
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error ?? `Relay rejected attachment (HTTP ${res.status})`);
    }
    const { attachment } = (await res.json()) as { attachment: ChatAttachment };
    const normalized: ChatAttachment = {
      ...attachment,
      scope: "room",
      ...(textPreview !== undefined && attachment.textPreview === undefined
        ? { textPreview }
        : {}),
    };
    this.attachments.put(normalized, uploadData);
    return normalized;
  }

  async handleLocalAttachmentDownload(
    attachmentId: string,
    scope: "room" | "dm",
  ): Promise<{ meta: ChatAttachment; localPath: string; data: Buffer } | null> {
    const cached = this.attachments.get(attachmentId);
    if (cached) {
      return cached;
    }
    if (scope !== "room" || !this.room || !this.relayUrl) {
      return null;
    }
    const httpBase = wsToHttpRelayUrl(this.relayUrl);
    const url = `${httpBase}/api/rooms/${encodeURIComponent(this.room.config.roomId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const res = await fetch(url, {
      headers: { "x-room-invite-code": this.room.config.inviteCode },
    });
    if (!res.ok) return null;

    const data = Buffer.from(await res.arrayBuffer());
    const mimeType =
      res.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
    const roomMeta = this.room.messages
      .flatMap((m) => m.attachments ?? [])
      .find((a) => a.id === attachmentId);
    const meta: ChatAttachment = roomMeta ?? {
      id: attachmentId,
      kind: classifyAttachmentKind(attachmentId, mimeType),
      name: attachmentId,
      mimeType,
      sizeBytes: data.length,
      scope: "room",
      redactedCount: 0,
    };
    const stored = this.attachments.put(meta, data);
    return { ...stored, data };
  }

  async dispose(): Promise<void> {
    this.relayClient.disconnect();
    for (const runtime of this.agents.values()) {
      await runtime.adapter.dispose();
    }
    this.agents.clear();
    for (const p of this.pendingApprovals.values()) clearTimeout(p.timer);
    for (const p of this.pendingEscalations.values()) clearTimeout(p.timer);
    this.attachments.dispose();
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
        if (this.relayUrl) {
          this.db.saveRecentRoom({
            roomId: msg.snapshot.config.roomId,
            roomName: msg.snapshot.config.name,
            inviteCode: msg.snapshot.config.inviteCode,
            relayUrl: this.relayUrl,
            displayName: this.displayName,
            lastJoinedAt: Date.now(),
          });
          this.options.broadcastUi({
            type: "local.recent_rooms.updated",
            recentRooms: this.db.listRecentRooms(),
          });
        }
        // Register all mounted local agents into the newly joined room
        for (const runtime of this.agents.values()) {
          this.registerAgentToRelay(runtime.meta);
        }
        if (this.hasJoinedCurrentSession) {
          this.toast("success", "Reconnected to room and synced latest messages");
        }
        this.hasJoinedCurrentSession = true;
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
        if (msg.code === "INVALID_INVITE" || msg.code === "ROOM_NOT_FOUND") {
          this.pendingJoin = null;
          this.relayClient.disconnect();
        }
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
          turns: this.room.turns.map((t) =>
            t.agentId === msg.agent.agentId && t.status === "running"
              ? {
                  ...t,
                  vendor: msg.agent.vendor,
                  model: msg.agent.model,
                  reasoningEffort: msg.agent.reasoningEffort,
                }
              : t,
          ),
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
              vendor: msg.vendor,
              model: msg.model,
              reasoningEffort: msg.reasoningEffort,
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

  private async evaluateTriggersForMessage(params: TriggerEvalParams): Promise<void> {
    if (!this.room) return;
    if (this.room.circuitState === "open") return;

    const mentionOrderMap = new Map<string, number>();
    params.mentions.forEach((m, idx) => {
      const lower = m.toLowerCase();
      if (!mentionOrderMap.has(lower)) {
        mentionOrderMap.set(lower, idx);
      }
    });

    const orderedRuntimes = Array.from(this.agents.values()).sort((a, b) => {
      const aRank = mentionOrderMap.get(a.meta.handle.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      const bRank = mentionOrderMap.get(b.meta.handle.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      return aRank - bRank;
    });

    for (const runtime of orderedRuntimes) {
      if (params.sourceAgentId && runtime.meta.agentId === params.sourceAgentId) {
        continue; // Never self-trigger
      }
      if (runtime.activeRoomTurnId) continue;

      const explicitlyMentioned = mentionOrderMap.has(runtime.meta.handle.toLowerCase());
      const eligibleForAutonomous =
        this.room.config.speakingMode === "autonomous" &&
        params.mentions.length === 0 &&
        !params.isAgentTriggered;

      if (runtime.activeDmMessageId || runtime.activeDmPromise) {
        if (explicitlyMentioned) {
          runtime.deferredRoomTrigger = params;
        } else if (eligibleForAutonomous && !runtime.deferredRoomTrigger) {
          runtime.deferredRoomTrigger = params;
        }
        continue;
      }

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
      if (eligibleForAutonomous) {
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
    runtime.activeRoomTurnId = turnId;
    runtime.activeRoomControlNote = null;

    try {
      if (runtime.activeDmPromise) {
        await runtime.activeDmPromise.catch(() => {});
      }
      if (!this.room || !this.agents.has(runtime.meta.agentId)) {
        return;
      }

      const roomId = this.room.config.roomId;
      const startedAt = Date.now();
      let totalRedactedCount = 0;
      let streamedSafeText = "";
      const streamRedactor = runtime.redactor.createStream();

      const systemPrompt = buildRoomSystemPrompt({
        agent: runtime.meta,
        ownerDisplayName: this.displayName,
        roomConfig: this.room.config,
        onlineAgents: this.room.agents,
        hasPrivateEscalationTool: true,
        workspacePath: runtime.meta.workspacePath,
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

      const callbacks = this.createRoomAdapterCallbacks(
        runtime,
        roomId,
        turnId,
        streamRedactor,
        (count, emittedText) => {
          totalRedactedCount += count;
          streamedSafeText += emittedText;
        },
      );

      const images = await this.collectImagesForRoomTurn(triggeredByMessageId);

      const input: AdapterTurnInput = {
        turnId,
        prompt,
        systemPrompt,
        safetyMode: runtime.meta.safetyMode,
        ...(images.length > 0 ? { images } : {}),
      };

      try {
        const result = await runtime.adapter.sendTurn(input, callbacks);
        const tail = streamRedactor.flush();
        if (tail.text) {
          totalRedactedCount += tail.count;
          streamedSafeText += tail.text;
          this.relayClient.send({
            v: PROTOCOL_VERSION,
            type: "agent.turn.delta",
            roomId,
            turnId,
            agentId: runtime.meta.agentId,
            textDelta: tail.text,
            redactedCount: tail.count,
          });
        }
        const rawFinal = result.finalText || result.errorMessage || "";
        const redactedFinal = runtime.redactor.redact(rawFinal);
        const finalRedactedCount = Math.max(totalRedactedCount, redactedFinal.count);
        const finalText = redactedFinal.text || streamedSafeText;
        const mentions = extractMentions(finalText);
        const finalControlNote = runtime.activeRoomControlNote ?? controlNote;

        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "agent.turn.end",
          roomId,
          turnId,
          agentId: runtime.meta.agentId,
          finalText,
          status: result.status,
          mentions,
          totalRedactedCount: finalRedactedCount,
          durationMs: Date.now() - startedAt,
          controlNote: finalControlNote,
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
          controlNote: runtime.activeRoomControlNote ?? controlNote,
        });
      }
    } finally {
      if (runtime.activeRoomTurnId === turnId) {
        runtime.activeRoomTurnId = null;
      }
      runtime.activeRoomControlNote = null;
      if (this.agents.has(runtime.meta.agentId)) {
        this.updateLocalAgentStatus(runtime, "idle");
      }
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

    // Prefer native mid-turn steer (e.g. Codex `turn/steer`) when adapter supports it
    if (runtime.activeRoomTurnId) {
      const steeredNatively =
        (await runtime.adapter
          .tryNativeSteer?.(runtime.activeRoomTurnId, envelope.payload.instruction)
          .catch(() => false)) ?? false;
      if (steeredNatively) {
        const safeInstruction = runtime.redactor.redact(envelope.payload.instruction).text;
        runtime.activeRoomControlNote = `Steered by ${envelope.actorDisplayName}`;
        this.relayClient.send({
          v: PROTOCOL_VERSION,
          type: "agent.turn.activity",
          roomId: envelope.roomId,
          turnId: runtime.activeRoomTurnId,
          agentId: runtime.meta.agentId,
          step: {
            stepId: `steer_${crypto.randomUUID().slice(0, 8)}`,
            toolName: "Steer",
            summary: `Steered by ${envelope.actorDisplayName}: ${safeInstruction.slice(0, 180)}`,
            status: "done",
            startedAt: Date.now(),
          },
        });
        return;
      }
    }

    // Fallback: interrupt active turn (if running), wait for its turn.end to flush, then request steered floor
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

  private async materializeImageAttachments(
    atts: ChatAttachment[],
    scope: "room" | "dm",
  ): Promise<AdapterImageInput[]> {
    const out: AdapterImageInput[] = [];
    for (const att of atts) {
      if (att.kind !== "image" || !isSupportedVisionMime(att.mimeType)) continue;
      if (out.length >= 4) break;
      const loaded = await this.handleLocalAttachmentDownload(att.id, scope).catch(() => null);
      if (!loaded) continue;
      out.push({
        attachmentId: att.id,
        name: att.name,
        mimeType: att.mimeType,
        localPath: loaded.localPath,
        dataBase64: loaded.data.toString("base64"),
      });
    }
    return out;
  }

  private async collectImagesForRoomTurn(
    triggeredByMessageId?: string,
  ): Promise<AdapterImageInput[]> {
    if (!this.room) return [];
    let targetMsg = triggeredByMessageId
      ? this.room.messages.find((m) => m.id === triggeredByMessageId)
      : undefined;
    if (!targetMsg) {
      for (let i = this.room.messages.length - 1; i >= Math.max(0, this.room.messages.length - 3); i--) {
        const candidate = this.room.messages[i];
        if (candidate?.attachments?.some((a) => a.kind === "image")) {
          targetMsg = candidate;
          break;
        }
      }
    }
    if (!targetMsg?.attachments?.length) return [];
    return this.materializeImageAttachments(targetMsg.attachments, "room");
  }

  private async runPrivateDmTurn(
    agentId: string,
    ownerText: string,
    attachments: ChatAttachment[] = [],
  ): Promise<void> {
    const runtime = this.agents.get(agentId);
    if (!runtime) return;
    if (!ownerText.trim() && attachments.length === 0) return;

    if (runtime.activeRoomTurnId) {
      this.toast(
        "warning",
        `@${runtime.meta.handle} is currently running a group turn. Reply to its escalation card or interrupt/steer it first.`,
      );
      return;
    }

    if (runtime.activeDmMessageId || runtime.activeDmPromise) {
      this.toast("warning", `@${runtime.meta.handle} is already answering a private DM.`);
      return;
    }

    const replyId = `dm_${crypto.randomUUID()}`;
    runtime.activeDmMessageId = replyId;

    const dmPromise = (async () => {
      const ownerMsg: PrivateDmMessage = {
        id: `dm_${crypto.randomUUID()}`,
        agentId,
        role: "owner",
        text: ownerText,
        ...(attachments.length > 0 ? { attachments } : {}),
        createdAt: Date.now(),
      };
      this.db.saveDmMessage(ownerMsg);
      this.options.broadcastUi({ type: "local.dm.message", message: ownerMsg });

      const systemPrompt = this.room
        ? buildRoomSystemPrompt({
            agent: runtime.meta,
            ownerDisplayName: this.displayName,
            roomConfig: this.room.config,
            onlineAgents: this.room.agents,
            hasPrivateEscalationTool: false,
            workspacePath: runtime.meta.workspacePath,
          })
        : `You are @${runtime.meta.handle}, a local coding agent in a private 1:1 DM with your owner ${this.displayName}. Your local workspace root directory is "${runtime.meta.workspacePath}". Always inspect files and run commands inside this directory.`;

      await this.ensureSessionStarted(runtime, systemPrompt);

      const attachmentParts: string[] = [];
      for (const att of attachments) {
        if (att.kind === "image") {
          attachmentParts.push(`[Attached image: ${att.name} (${att.mimeType})]`);
        } else if (att.kind === "text") {
          const loaded = await this.handleLocalAttachmentDownload(att.id, "dm");
          const body = loaded ? loaded.data.toString("utf8").slice(0, 8000) : att.textPreview ?? "";
          attachmentParts.push(`[Attached text file: ${att.name}]\n\`\`\`\n${body}\n\`\`\``);
        } else {
          attachmentParts.push(
            `[Attached file: ${att.name} (${att.mimeType}, ${att.sizeBytes} bytes)]`,
          );
        }
      }
      const promptOwnerMessage = [ownerText.trim(), ...attachmentParts].filter(Boolean).join("\n\n");
      const dmImages = await this.materializeImageAttachments(attachments, "dm");

      const recentRoomTranscript = this.room
        ? mergeRoomTranscript(this.room.messages, this.room.turns, 8)
        : [];
      const prompt = buildPrivateDmPrompt({
        ownerDisplayName: this.displayName,
        ownerMessage: promptOwnerMessage,
        recentRoomTranscript,
      });

      this.options.broadcastUi({
        type: "local.dm.turn.start",
        agentId,
        messageId: replyId,
      });

      let streamed = "";
      const steps: TurnActivityStep[] = [];
      let status: "completed" | "interrupted" | "error" = "completed";
      let finalText = "";

      try {
        const result = await runtime.adapter.sendTurn(
          {
            turnId: replyId,
            prompt,
            systemPrompt,
            safetyMode: runtime.meta.safetyMode,
            isPrivateDm: true,
            ...(dmImages.length > 0 ? { images: dmImages } : {}),
          },
          {
            onActivity: (step) => {
              // Private DM tool activity stays strictly local
              const idx = steps.findIndex((s) => s.stepId === step.stepId);
              if (idx >= 0) steps[idx] = step;
              else steps.push(step);
              this.options.broadcastUi({
                type: "local.dm.activity",
                agentId,
                messageId: replyId,
                step,
              });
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

        status =
          result.status === "interrupted"
            ? "interrupted"
            : result.status === "error"
              ? "error"
              : "completed";
        finalText =
          result.finalText ||
          streamed ||
          result.errorMessage ||
          (status === "interrupted" ? "(interrupted by owner)" : "(no output)");
      } catch (err) {
        status = "error";
        finalText = streamed || `Agent error: ${err instanceof Error ? err.message : String(err)}`;
      }

      const agentMsg: PrivateDmMessage = {
        id: replyId,
        agentId,
        role: "agent",
        text: finalText,
        steps: steps.length > 0 ? steps : undefined,
        status,
        createdAt: Date.now(),
      };
      this.db.saveDmMessage(agentMsg);
      this.options.broadcastUi({
        type: "local.dm.turn.end",
        agentId,
        messageId: replyId,
        finalText,
        steps: steps.length > 0 ? steps : undefined,
        status,
      });
    })();

    runtime.activeDmPromise = dmPromise;
    try {
      await dmPromise;
    } finally {
      if (runtime.activeDmMessageId === replyId) {
        runtime.activeDmMessageId = null;
      }
      if (runtime.activeDmPromise === dmPromise) {
        runtime.activeDmPromise = null;
      }
      const deferred = runtime.deferredRoomTrigger;
      runtime.deferredRoomTrigger = null;
      if (deferred && this.room && this.agents.has(agentId)) {
        void this.evaluateTriggersForMessage(deferred);
      }
    }
  }

  private async runDmSummarizeForGroup(
    requestId: string,
    agentId: string,
    sourceText: string,
  ): Promise<void> {
    const runtime = this.agents.get(agentId);
    if (!runtime) {
      this.options.broadcastUi({
        type: "local.dm.summarize.result",
        requestId,
        agentId,
        ok: false,
        error: "Local agent is no longer mounted.",
      });
      return;
    }

    if (runtime.activeRoomTurnId || runtime.activeDmMessageId || runtime.activeDmPromise) {
      this.options.broadcastUi({
        type: "local.dm.summarize.result",
        requestId,
        agentId,
        ok: false,
        error: `@${runtime.meta.handle} is currently busy; wait for the current turn to finish.`,
      });
      return;
    }

    const turnId = `sum_${requestId}`;
    runtime.activeDmMessageId = turnId;

    const sumPromise = (async () => {
      try {
        const systemPrompt = this.room
          ? buildRoomSystemPrompt({
              agent: runtime.meta,
              ownerDisplayName: this.displayName,
              roomConfig: this.room.config,
              onlineAgents: this.room.agents,
              hasPrivateEscalationTool: false,
              workspacePath: runtime.meta.workspacePath,
            })
          : `You are @${runtime.meta.handle}, helping your owner ${this.displayName} prepare a clean group summary.`;

        await this.ensureSessionStarted(runtime, systemPrompt);

        const prompt = [
          "[LOCAL DRAFT HELPER — NOT POSTED TO GROUP ROOM]",
          "Rewrite the private note below into a concise, technical, secret-free group room update.",
          "Include only concrete root-cause findings, file/line references, and actionable next steps or @mentions.",
          "Never include raw secrets, credentials, or private owner instructions.",
          "",
          "Private note to summarize:",
          sourceText,
        ].join("\n");

        let streamed = "";
        const result = await runtime.adapter.sendTurn(
          {
            turnId,
            prompt,
            systemPrompt,
            safetyMode: "read_only",
            isPrivateDm: true,
          },
          {
            onActivity: () => {},
            onTextDelta: (delta) => {
              streamed += delta;
            },
            requestApproval: async () => ({
              approved: false,
              reason: "Read-only draft summarization",
            }),
          },
        );

        if (result.status === "error") {
          this.options.broadcastUi({
            type: "local.dm.summarize.result",
            requestId,
            agentId,
            ok: false,
            error: result.errorMessage ?? "Failed to summarize draft.",
          });
          return;
        }
        if (result.status === "interrupted") {
          this.options.broadcastUi({
            type: "local.dm.summarize.result",
            requestId,
            agentId,
            ok: false,
            error: "Draft summarization was interrupted.",
          });
          return;
        }

        const rawSummary = (result.finalText || streamed).trim();
        if (!rawSummary) {
          this.options.broadcastUi({
            type: "local.dm.summarize.result",
            requestId,
            agentId,
            ok: false,
            error: "Agent returned an empty summary.",
          });
          return;
        }

        const safeSummary = runtime.redactor.redact(rawSummary).text;
        this.options.broadcastUi({
          type: "local.dm.summarize.result",
          requestId,
          agentId,
          ok: true,
          summaryText: safeSummary,
        });
      } catch (err) {
        this.options.broadcastUi({
          type: "local.dm.summarize.result",
          requestId,
          agentId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    runtime.activeDmPromise = sumPromise;
    try {
      await sumPromise;
    } finally {
      if (runtime.activeDmMessageId === turnId) {
        runtime.activeDmMessageId = null;
      }
      if (runtime.activeDmPromise === sumPromise) {
        runtime.activeDmPromise = null;
      }
      const deferred = runtime.deferredRoomTrigger;
      runtime.deferredRoomTrigger = null;
      if (deferred && this.room && this.agents.has(agentId)) {
        void this.evaluateTriggersForMessage(deferred);
      }
    }
  }

  private createRoomAdapterCallbacks(
    runtime: MountedAgentRuntime,
    roomId: string,
    turnId: string,
    streamRedactor: StreamingSecretRedactor,
    onSafeDelta: (redactedCount: number, emittedText: string) => void,
  ): AdapterCallbacks {
    return {
      onStatus: (status, detail) => {
        const safeDetail = detail ? runtime.redactor.redact(detail).text : undefined;
        this.updateLocalAgentStatus(runtime, status, safeDetail);
      },
      onActivity: (step) => {
        const redactedSummary = runtime.redactor.redact(step.summary);
        onSafeDelta(redactedSummary.count, "");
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
        const redacted = streamRedactor.push(delta);
        if (!redacted.text) return;
        onSafeDelta(redacted.count, redacted.text);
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

  private cancelPendingForAgent(
    agentId: string,
    reason: string,
    onlyRoomEscalations: boolean = false,
  ): void {
    for (const [approvalId, pending] of Array.from(this.pendingApprovals.entries())) {
      if (pending.request.agentId !== agentId) continue;
      clearTimeout(pending.timer);
      this.pendingApprovals.delete(approvalId);
      pending.resolve({ approved: false, reason });
      this.options.broadcastUi({
        type: "local.approval.resolved",
        approvalId,
        decision: "deny",
      });
    }

    for (const [escalationId, pending] of Array.from(this.pendingEscalations.entries())) {
      if (pending.request.agentId !== agentId) continue;
      if (onlyRoomEscalations && !pending.request.roomTurnId) continue;
      clearTimeout(pending.timer);
      this.pendingEscalations.delete(escalationId);
      pending.resolve(reason);
      this.options.broadcastUi({
        type: "local.dm.escalation.resolved",
        escalationId,
        agentId,
        replyText: reason,
      });
    }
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
      model: runtime.meta.model,
      reasoningEffort: runtime.meta.reasoningEffort,
      ownerMcp: mcpBridge,
      onMetadata: (metaUpdate) => {
        const nextVendor = metaUpdate.vendor ?? runtime.meta.vendor;
        const nextModel = metaUpdate.model ?? runtime.meta.model;
        const nextEffort = metaUpdate.reasoningEffort ?? runtime.meta.reasoningEffort;
        if (
          nextVendor === runtime.meta.vendor &&
          nextModel === runtime.meta.model &&
          nextEffort === runtime.meta.reasoningEffort
        ) {
          return;
        }
        runtime.meta = {
          ...runtime.meta,
          vendor: nextVendor,
          model: nextModel,
          reasoningEffort: nextEffort,
        };
        this.db.saveAgentPreset(this.buildPresetFromMeta(runtime.meta));
        this.options.broadcastUi({
          type: "local.presets.updated",
          savedPresets: this.db.listAgentPresets(),
        });
        this.broadcastMountedAgents();
        if (this.room) {
          this.relayClient.send({
            v: PROTOCOL_VERSION,
            type: "agent.update",
            roomId: this.room.config.roomId,
            agentId: runtime.meta.agentId,
            vendor: nextVendor,
            model: nextModel,
            reasoningEffort: nextEffort,
          });
        }
      },
    });
    runtime.sessionStarted = true;
  }

  private buildOwnerMcpBridge(agentId: string): OwnerMcpBridgeConfig {
    const jsCandidates = [
      path.join(currentDir, "mcp", "owner-dm-mcp.js"),
      path.resolve(currentDir, "../dist/mcp/owner-dm-mcp.js"),
    ];
    const jsPath = jsCandidates.find((p) => fs.existsSync(p));
    const tsPath = path.join(currentDir, "mcp", "owner-dm-mcp.ts");
    const useTs = !jsPath && fs.existsSync(tsPath);
    return {
      command: process.execPath,
      args: useTs ? ["--import", "tsx", tsPath] : [jsPath ?? jsCandidates[0]!],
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
      vendor: meta.vendor,
      model: meta.model,
      reasoningEffort: meta.reasoningEffort,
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
        for (const s of runtime.redactor.getExactSecrets()) {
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

  private expandWorkspacePath(rawPath: string): string {
    const trimmed = rawPath.trim() || ".";
    if (trimmed === "~") return os.homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return path.resolve(os.homedir(), trimmed.slice(2));
    }
    return path.resolve(trimmed);
  }

  private buildPresetFromMeta(meta: LocalMountedAgent): SavedAgentPreset {
    const hash = crypto
      .createHash("sha256")
      .update(`${meta.handle.toLowerCase()}::${meta.workspacePath}`)
      .digest("hex")
      .slice(0, 12);
    return {
      presetId: `pst_${hash}`,
      handle: meta.handle,
      provider: meta.provider,
      vendor: meta.vendor,
      model: meta.model,
      reasoningEffort: meta.reasoningEffort,
      workspacePath: meta.workspacePath,
      repoName: meta.repoName,
      repoSummary: meta.repoSummary,
      keywords: meta.keywords,
      interruptPolicy: meta.interruptPolicy,
      interruptAllowlist: meta.interruptAllowlist,
      safetyMode: meta.safetyMode,
      envRedactionEnabled: meta.envRedactionEnabled,
      updatedAt: Date.now(),
    };
  }

  private listLocalDirectories(
    requestId: string,
    rawTargetPath?: string,
  ): Extract<DaemonToUiMessage, { type: "local.fs.list_dirs.result" }> {
    let resolved = rawTargetPath?.trim()
      ? this.expandWorkspacePath(rawTargetPath)
      : process.cwd();
    try {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        const parentFallback = path.dirname(resolved);
        if (fs.existsSync(parentFallback) && fs.statSync(parentFallback).isDirectory()) {
          resolved = parentFallback;
        } else {
          return {
            type: "local.fs.list_dirs.result",
            requestId,
            currentPath: resolved,
            parentPath: parentFallback !== resolved ? parentFallback : null,
            isGitRepo: false,
            suggestedRepoName: path.basename(resolved) || "workspace",
            entries: [],
            error: `Directory not accessible: ${resolved}`,
          };
        }
      }
      const dirents = fs.readdirSync(resolved, { withFileTypes: true });
      const entries: DirectoryEntry[] = dirents
        .filter((d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules")
        .map((d) => {
          const entryPath = path.join(resolved, d.name);
          return {
            name: d.name,
            path: entryPath,
            isGitRepo: fs.existsSync(path.join(entryPath, ".git")),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 200);

      const parent = path.dirname(resolved);
      return {
        type: "local.fs.list_dirs.result",
        requestId,
        currentPath: resolved,
        parentPath: parent !== resolved ? parent : null,
        isGitRepo: fs.existsSync(path.join(resolved, ".git")),
        suggestedRepoName: path.basename(resolved) || "workspace",
        entries,
      };
    } catch (err) {
      const parent = path.dirname(resolved);
      return {
        type: "local.fs.list_dirs.result",
        requestId,
        currentPath: resolved,
        parentPath: parent !== resolved ? parent : null,
        isGitRepo: false,
        suggestedRepoName: path.basename(resolved) || "workspace",
        entries: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async pickLocalDirectory(
    requestId: string,
    rawInitialPath?: string,
  ): Promise<Extract<DaemonToUiMessage, { type: "local.fs.pick_dir.result" }>> {
    let defaultDir = os.homedir();
    if (rawInitialPath?.trim()) {
      const candidate = this.expandWorkspacePath(rawInitialPath);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        defaultDir = candidate;
      }
    }

    try {
      let chosenRaw = "";
      if (process.platform === "darwin") {
        const script = [
          "on run argv",
          "set startPath to POSIX file (item 1 of argv)",
          'set chosenFolder to choose folder with prompt "Select Local Repository Folder for Cyber-Chat" default location startPath',
          "return POSIX path of chosenFolder",
          "end run",
        ].join("\n");
        const { stdout } = await execFileAsync("osascript", ["-e", script, "--", defaultDir], {
          timeout: 120_000,
        });
        chosenRaw = stdout.trim();
      } else if (process.platform === "win32") {
        const psScript = [
          "Add-Type -AssemblyName System.Windows.Forms",
          "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
          "$d.Description = 'Select Local Repository Folder for Cyber-Chat'",
          `$d.SelectedPath = '${defaultDir.replace(/'/g, "''")}'`,
          "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }",
        ].join("; ");
        const { stdout } = await execFileAsync(
          "powershell",
          ["-NoProfile", "-STA", "-Command", psScript],
          { timeout: 120_000 },
        );
        chosenRaw = stdout.trim();
        if (!chosenRaw) {
          return { type: "local.fs.pick_dir.result", requestId, canceled: true };
        }
      } else {
        const { stdout } = await execFileAsync(
          "zenity",
          [
            "--file-selection",
            "--directory",
            "--title=Select Local Repository Folder for Cyber-Chat",
            `--filename=${defaultDir.endsWith("/") ? defaultDir : `${defaultDir}/`}`,
          ],
          { timeout: 120_000 },
        );
        chosenRaw = stdout.trim();
      }

      if (!chosenRaw) {
        return { type: "local.fs.pick_dir.result", requestId, canceled: true };
      }

      const selectedPath =
        chosenRaw.length > 1 ? chosenRaw.replace(/[/\\]+$/, "") : chosenRaw;
      return {
        type: "local.fs.pick_dir.result",
        requestId,
        canceled: false,
        selectedPath,
        suggestedRepoName: path.basename(selectedPath) || "workspace",
        isGitRepo: fs.existsSync(path.join(selectedPath, ".git")),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stderr =
        typeof err === "object" && err && "stderr" in err ? String((err as { stderr: unknown }).stderr) : "";
      const combined = `${msg}\n${stderr}`;
      if (/User canceled|-128|status 1/i.test(combined) && process.platform !== "darwin") {
        return { type: "local.fs.pick_dir.result", requestId, canceled: true };
      }
      if (/User canceled|-128/i.test(combined)) {
        return { type: "local.fs.pick_dir.result", requestId, canceled: true };
      }
      return {
        type: "local.fs.pick_dir.result",
        requestId,
        canceled: false,
        error: msg,
      };
    }
  }

  private toast(level: "info" | "success" | "warning" | "error", message: string): void {
    this.options.broadcastUi({ type: "local.toast", level, message });
  }
}
