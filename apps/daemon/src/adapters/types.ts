import type { AgentProvider, SafetyMode, TurnActivityStep } from "@cyber-chat/protocol";

export interface OwnerMcpBridgeConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface AdapterSessionConfig {
  agentId: string;
  handle: string;
  workspacePath: string;
  safetyMode: SafetyMode;
  systemPrompt: string;
  ownerMcp?: OwnerMcpBridgeConfig;
}

export interface AdapterTurnInput {
  turnId: string;
  prompt: string;
  systemPrompt: string;
  safetyMode: SafetyMode;
  isPrivateDm?: boolean;
}

export interface AdapterApprovalPrompt {
  toolName: string;
  summary: string;
  inputPreview: string;
}

export interface AdapterEscalationPrompt {
  question: string;
  options?: string[];
  contextSummary?: string;
}

export interface AdapterCallbacks {
  onStatus?: (status: "thinking" | "streaming" | "waiting_input" | "waiting_approval", detail?: string) => void;
  onActivity: (step: TurnActivityStep) => void;
  onTextDelta: (delta: string) => void;
  requestApproval: (req: AdapterApprovalPrompt) => Promise<{ approved: boolean; reason?: string }>;
  requestOwnerEscalation?: (req: AdapterEscalationPrompt) => Promise<string>;
}

export interface AdapterTurnResult {
  finalText: string;
  status: "completed" | "interrupted" | "steered" | "error";
  errorMessage?: string;
}

export interface AgentAdapter {
  readonly provider: AgentProvider;
  startSession(config: AdapterSessionConfig): Promise<void>;
  sendTurn(input: AdapterTurnInput, callbacks: AdapterCallbacks): Promise<AdapterTurnResult>;
  interrupt(turnId: string): Promise<void>;
  steer(
    turnId: string,
    instruction: string,
    input: AdapterTurnInput,
    callbacks: AdapterCallbacks,
  ): Promise<AdapterTurnResult>;
  dispose(): Promise<void>;
}

const SAFE_READONLY_COMMANDS = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "rg",
  "grep",
  "find",
  "tree",
  "stat",
  "file",
  "which",
  "env",
  "git",
  "echo",
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "blame",
  "ls-files",
  "grep",
]);

/**
 * Strict read-only shell classifier used when an agent is in `read_only` mode.
 * Rejects redirections, command substitution, pipes into unknown commands, and mutating commands.
 */
export function isReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  // Reject shell chaining, redirections, command substitutions, or backgrounding
  if (/[><`$;]|&&|\|\||\$\(/.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split("|").map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;

  for (const seg of segments) {
    const parts = seg.split(/\s+/);
    const bin = parts[0];
    if (!bin || !SAFE_READONLY_COMMANDS.has(bin)) {
      return false;
    }
    if (bin === "git") {
      const sub = parts[1];
      if (!sub || !SAFE_GIT_SUBCOMMANDS.has(sub)) {
        return false;
      }
    }
    if (bin === "find" && /\s-(?:delete|exec|execdir|ok)\b/.test(seg)) {
      return false;
    }
  }
  return true;
}

export const READONLY_CLAUDE_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "mcp__cyber_chat_owner_dm__ask_owner_privately",
]);
