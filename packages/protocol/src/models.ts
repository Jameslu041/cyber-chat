import { z } from "zod";

export const PROTOCOL_VERSION = 1 as const;

export const AgentProviderSchema = z.enum(["codex", "claude", "mock", "acp"]);
export type AgentProvider = z.infer<typeof AgentProviderSchema>;

export const AgentStatusSchema = z.enum([
  "idle",
  "triaging",
  "queued",
  "thinking",
  "streaming",
  "waiting_input",
  "waiting_approval",
  "error",
]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const InterruptPolicySchema = z.enum(["owner_only", "allowlist", "room"]);
export type InterruptPolicy = z.infer<typeof InterruptPolicySchema>;

export const SafetyModeSchema = z.enum(["read_only", "approve_writes"]);
export type SafetyMode = z.infer<typeof SafetyModeSchema>;

export const SpeakingModeSchema = z.enum(["mention_only", "autonomous"]);
export type SpeakingMode = z.infer<typeof SpeakingModeSchema>;

export const CircuitStateSchema = z.enum(["closed", "open"]);
export type CircuitState = z.infer<typeof CircuitStateSchema>;

export const MemberCardSchema = z.object({
  memberId: z.string().min(4).max(64),
  displayName: z.string().min(1).max(64),
  publicKeyB64: z.string().min(16),
  online: z.boolean(),
  joinedAt: z.number().int(),
});
export type MemberCard = z.infer<typeof MemberCardSchema>;

export const AgentCardSchema = z.object({
  agentId: z.string().min(4).max(64),
  ownerMemberId: z.string().min(4).max(64),
  handle: z
    .string()
    .min(2)
    .max(40)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "Handle must be alphanumeric with - or _"),
  provider: AgentProviderSchema,
  repoName: z.string().min(1).max(80),
  repoSummary: z.string().max(500).default(""),
  status: AgentStatusSchema.default("idle"),
  statusDetail: z.string().max(240).optional(),
  interruptPolicy: InterruptPolicySchema.default("owner_only"),
  interruptAllowlist: z.array(z.string()).default([]),
  safetyMode: SafetyModeSchema.default("read_only"),
});
export type AgentCard = z.infer<typeof AgentCardSchema>;

export const RoomConfigSchema = z.object({
  roomId: z.string().min(4).max(64),
  name: z.string().min(1).max(80),
  inviteCode: z.string().min(6).max(64),
  speakingMode: SpeakingModeSchema.default("mention_only"),
  maxAgentOnlyTurns: z.number().int().min(1).max(20).default(5),
  floorBidWindowMs: z.number().int().min(50).max(5000).default(600),
  allowAutoChaining: z.boolean().default(true),
  createdAt: z.number().int(),
});
export type RoomConfig = z.infer<typeof RoomConfigSchema>;

export const ChatMessageSchema = z.object({
  id: z.string(),
  roomId: z.string(),
  senderKind: z.enum(["human", "system"]),
  senderId: z.string(),
  senderName: z.string(),
  text: z.string().max(20000),
  mentions: z.array(z.string()).default([]),
  redactedCount: z.number().int().min(0).default(0),
  sourceDmAgentHandle: z.string().optional(),
  createdAt: z.number().int(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const TurnActivityStepSchema = z.object({
  stepId: z.string(),
  toolName: z.string().max(80),
  summary: z.string().max(400),
  status: z.enum(["running", "done", "denied", "error"]),
  startedAt: z.number().int(),
  durationMs: z.number().int().min(0).optional(),
});
export type TurnActivityStep = z.infer<typeof TurnActivityStepSchema>;

export const AgentTurnEndStatusSchema = z.enum([
  "completed",
  "interrupted",
  "steered",
  "error",
]);
export type AgentTurnEndStatus = z.infer<typeof AgentTurnEndStatusSchema>;

export const AgentTurnRecordSchema = z.object({
  turnId: z.string(),
  roomId: z.string(),
  agentId: z.string(),
  agentHandle: z.string(),
  ownerMemberId: z.string(),
  provider: AgentProviderSchema,
  repoName: z.string(),
  triggeredByMessageId: z.string().optional(),
  triggerKind: z.enum(["mention", "autonomous", "steer"]),
  status: z.enum(["running", "completed", "interrupted", "steered", "error"]),
  steps: z.array(TurnActivityStepSchema).default([]),
  text: z.string().default(""),
  mentions: z.array(z.string()).default([]),
  redactedCount: z.number().int().min(0).default(0),
  startedAt: z.number().int(),
  endedAt: z.number().int().optional(),
  durationMs: z.number().int().min(0).optional(),
  controlNote: z.string().optional(),
});
export type AgentTurnRecord = z.infer<typeof AgentTurnRecordSchema>;

export const ActiveFloorSchema = z.object({
  turnId: z.string(),
  agentId: z.string(),
  agentHandle: z.string(),
  ownerMemberId: z.string(),
  grantedAt: z.number().int(),
});
export type ActiveFloor = z.infer<typeof ActiveFloorSchema>;

export const RoomSnapshotSchema = z.object({
  config: RoomConfigSchema,
  members: z.array(MemberCardSchema),
  agents: z.array(AgentCardSchema),
  messages: z.array(ChatMessageSchema),
  turns: z.array(AgentTurnRecordSchema),
  circuitState: CircuitStateSchema,
  consecutiveAgentTurns: z.number().int().min(0),
  activeFloor: ActiveFloorSchema.nullable(),
  queuedAgentIds: z.array(z.string()).default([]),
});
export type RoomSnapshot = z.infer<typeof RoomSnapshotSchema>;

export const PrivateDmMessageSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  role: z.enum(["owner", "agent", "escalation", "system"]),
  text: z.string(),
  options: z.array(z.string()).optional(),
  escalationId: z.string().optional(),
  resolvedOption: z.string().optional(),
  createdAt: z.number().int(),
});
export type PrivateDmMessage = z.infer<typeof PrivateDmMessageSchema>;

export const LocalApprovalRequestSchema = z.object({
  approvalId: z.string(),
  agentId: z.string(),
  agentHandle: z.string(),
  toolName: z.string(),
  summary: z.string(),
  inputPreview: z.string(),
  createdAt: z.number().int(),
});
export type LocalApprovalRequest = z.infer<typeof LocalApprovalRequestSchema>;

export const PrivateEscalationRequestSchema = z.object({
  escalationId: z.string(),
  agentId: z.string(),
  agentHandle: z.string(),
  roomTurnId: z.string().optional(),
  question: z.string(),
  options: z.array(z.string()).optional(),
  contextSummary: z.string().optional(),
  createdAt: z.number().int(),
});
export type PrivateEscalationRequest = z.infer<typeof PrivateEscalationRequestSchema>;

export const DetectedCliSchema = z.object({
  provider: AgentProviderSchema,
  command: z.string(),
  available: z.boolean(),
  version: z.string().optional(),
  path: z.string().optional(),
});
export type DetectedCli = z.infer<typeof DetectedCliSchema>;

export const LocalMountedAgentSchema = AgentCardSchema.extend({
  workspacePath: z.string(),
  keywords: z.array(z.string()).default([]),
  envRedactionEnabled: z.boolean().default(true),
  redactedEnvKeysCount: z.number().int().min(0).default(0),
});
export type LocalMountedAgent = z.infer<typeof LocalMountedAgentSchema>;
