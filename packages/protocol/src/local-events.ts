import { z } from "zod";
import {
  AgentProviderSchema,
  DetectedCliSchema,
  InterruptPolicySchema,
  LocalApprovalRequestSchema,
  LocalMountedAgentSchema,
  PrivateDmMessageSchema,
  PrivateEscalationRequestSchema,
  RoomSnapshotSchema,
  SafetyModeSchema,
  SpeakingModeSchema,
} from "./models.js";
import { RelayToDaemonMessageSchema } from "./relay-events.js";

export const UiToDaemonMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("local.room.create"),
    relayUrl: z.string().url(),
    roomName: z.string().min(1).max(80),
    displayName: z.string().min(1).max(64),
    speakingMode: SpeakingModeSchema.default("mention_only"),
    maxAgentOnlyTurns: z.number().int().min(1).max(20).default(5),
  }),
  z.object({
    type: z.literal("local.room.join"),
    relayUrl: z.string().url(),
    roomId: z.string().min(4),
    inviteCode: z.string().min(6),
    displayName: z.string().min(1).max(64),
  }),
  z.object({
    type: z.literal("local.room.leave"),
  }),
  z.object({
    type: z.literal("local.room.config.update"),
    speakingMode: SpeakingModeSchema.optional(),
    maxAgentOnlyTurns: z.number().int().min(1).max(20).optional(),
    allowAutoChaining: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("local.room.circuit.resume"),
    grantExtraTurns: z.number().int().min(1).max(10).default(3),
  }),
  z.object({
    type: z.literal("local.chat.send"),
    text: z.string().min(1).max(20000),
  }),
  z.object({
    type: z.literal("local.agent.mount"),
    handle: z
      .string()
      .min(2)
      .max(40)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
    provider: AgentProviderSchema,
    workspacePath: z.string().min(1),
    repoName: z.string().min(1).max(80),
    repoSummary: z.string().max(500).default(""),
    keywords: z.array(z.string()).default([]),
    interruptPolicy: InterruptPolicySchema.default("owner_only"),
    interruptAllowlist: z.array(z.string()).default([]),
    safetyMode: SafetyModeSchema.default("read_only"),
    envRedactionEnabled: z.boolean().default(true),
  }),
  z.object({
    type: z.literal("local.agent.unmount"),
    agentId: z.string().min(4),
  }),
  z.object({
    type: z.literal("local.agent.update_policy"),
    agentId: z.string().min(4),
    interruptPolicy: InterruptPolicySchema.optional(),
    interruptAllowlist: z.array(z.string()).optional(),
    safetyMode: SafetyModeSchema.optional(),
    repoSummary: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal("local.agent.interrupt"),
    targetAgentId: z.string().min(4),
    reason: z.string().max(300).optional(),
  }),
  z.object({
    type: z.literal("local.agent.steer"),
    targetAgentId: z.string().min(4),
    instruction: z.string().min(1).max(4000),
  }),
  z.object({
    type: z.literal("local.approval.resolve"),
    approvalId: z.string(),
    decision: z.enum(["approve", "deny"]),
    reason: z.string().max(300).optional(),
  }),
  z.object({
    type: z.literal("local.dm.history.request"),
    agentId: z.string().min(4),
  }),
  z.object({
    type: z.literal("local.dm.send"),
    agentId: z.string().min(4),
    text: z.string().min(1).max(20000),
  }),
  z.object({
    type: z.literal("local.dm.escalation.reply"),
    escalationId: z.string(),
    agentId: z.string().min(4),
    replyText: z.string().min(1).max(4000),
  }),
  z.object({
    type: z.literal("local.dm.publish_to_room"),
    agentId: z.string().min(4),
    text: z.string().min(1).max(20000),
  }),
  z.object({
    type: z.literal("local.dm.interrupt"),
    agentId: z.string().min(4),
  }),
  z.object({
    type: z.literal("local.cli.detect"),
  }),
]);
export type UiToDaemonMessage = z.infer<typeof UiToDaemonMessageSchema>;

export const DaemonToUiMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("local.state.snapshot"),
    memberId: z.string(),
    publicKeyB64: z.string(),
    displayName: z.string(),
    defaultRelayUrl: z.string(),
    relayUrl: z.string().nullable(),
    relayStatus: z.enum(["disconnected", "connecting", "connected", "error"]),
    detectedClis: z.array(DetectedCliSchema),
    room: RoomSnapshotSchema.nullable(),
    mountedAgents: z.array(LocalMountedAgentSchema),
    pendingApprovals: z.array(LocalApprovalRequestSchema),
    pendingEscalations: z.array(PrivateEscalationRequestSchema),
  }),
  z.object({
    type: z.literal("local.relay.status"),
    relayStatus: z.enum(["disconnected", "connecting", "connected", "error"]),
    relayUrl: z.string().nullable(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal("local.relay.event"),
    event: RelayToDaemonMessageSchema,
  }),
  z.object({
    type: z.literal("local.agents.updated"),
    mountedAgents: z.array(LocalMountedAgentSchema),
  }),
  z.object({
    type: z.literal("local.approval.request"),
    request: LocalApprovalRequestSchema,
  }),
  z.object({
    type: z.literal("local.approval.resolved"),
    approvalId: z.string(),
    decision: z.enum(["approve", "deny"]),
  }),
  z.object({
    type: z.literal("local.dm.history"),
    agentId: z.string(),
    messages: z.array(PrivateDmMessageSchema),
  }),
  z.object({
    type: z.literal("local.dm.message"),
    message: PrivateDmMessageSchema,
  }),
  z.object({
    type: z.literal("local.dm.delta"),
    agentId: z.string(),
    messageId: z.string(),
    textDelta: z.string(),
  }),
  z.object({
    type: z.literal("local.dm.turn.end"),
    agentId: z.string(),
    messageId: z.string(),
    finalText: z.string(),
  }),
  z.object({
    type: z.literal("local.dm.escalation.request"),
    request: PrivateEscalationRequestSchema,
  }),
  z.object({
    type: z.literal("local.dm.escalation.resolved"),
    escalationId: z.string(),
    agentId: z.string(),
    replyText: z.string(),
  }),
  z.object({
    type: z.literal("local.toast"),
    level: z.enum(["info", "success", "warning", "error"]),
    message: z.string(),
  }),
]);
export type DaemonToUiMessage = z.infer<typeof DaemonToUiMessageSchema>;
