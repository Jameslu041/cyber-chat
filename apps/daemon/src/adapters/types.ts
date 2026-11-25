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
  model?: string;
  reasoningEffort?: string;
  ownerMcp?: OwnerMcpBridgeConfig;
  onMetadata?: (meta: { vendor?: string; model?: string; reasoningEffort?: string }) => void;
}

export interface AdapterImageInput {
  attachmentId: string;
  name: string;
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  localPath: string;
  dataBase64: string;
}

export interface AdapterTurnInput {
  turnId: string;
  prompt: string;
  systemPrompt: string;
  safetyMode: SafetyMode;
  isPrivateDm?: boolean;
  images?: AdapterImageInput[];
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
  tryNativeSteer?(turnId: string, instruction: string): Promise<boolean>;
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

const DANGEROUS_GIT_FLAGS = new Set([
  "--output",
  "--ext-diff",
  "--textconv",
  "--exec",
  "--open-files-in-pager",
  "--upload-pack",
]);

const READONLY_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-l",
  "--list",
  "-v",
  "-vv",
  "--verbose",
  "--show-current",
  "--merged",
  "--no-merged",
  "--contains",
]);

const BRANCH_VALUE_FLAGS = new Set(["-l", "--list", "--contains", "--merged", "--no-merged"]);

const DANGEROUS_FIND_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitShellTokens(segment: string): string[] {
  return segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
}

/**
 * Checks whether a path refers to a local secret file (.env, SSH/AWS/GPG keys, RC creds, /proc/environ)
 * that must never be auto-read in read_only mode.
 */
export function isSensitiveFilePath(filePath: string): boolean {
  const cleaned = stripOuterQuotes(filePath).replace(/\\/g, "/");
  if (!cleaned) return false;
  const segments = cleaned.split("/").filter(Boolean);
  const basename = (segments[segments.length - 1] ?? "").toLowerCase();

  const isEnvFile =
    basename === ".env" || basename.startsWith(".env.") || /^\.env[*?]/.test(basename);
  if (isEnvFile && !/\.(?:example|sample|template|dist)$/i.test(basename)) {
    return true;
  }

  if (segments.some((s) => /^(?:\.ssh|\.aws|\.gnupg|\.cyber-chat)$/i.test(s))) {
    return true;
  }

  if (
    /^(?:id_rsa|id_ed25519|id_ecdsa)(?:\..*)?$/.test(basename) &&
    !basename.endsWith(".pub")
  ) {
    return true;
  }

  if (basename === ".npmrc" || basename === ".netrc" || basename === ".pypirc") {
    return true;
  }

  if (
    /^\/proc\/[^/]+\/environ$/i.test(cleaned) ||
    (segments[0]?.toLowerCase() === "proc" && basename === "environ")
  ) {
    return true;
  }

  return false;
}

function isSafeGitBranchInvocation(branchArgs: string[]): boolean {
  let inListMode = false;
  let expectingValue = false;

  for (const rawArg of branchArgs) {
    const arg = stripOuterQuotes(rawArg);
    if (arg.startsWith("-")) {
      expectingValue = false;
      if (arg === "-l" || arg === "--list") {
        inListMode = true;
        continue;
      }
      if (READONLY_BRANCH_FLAGS.has(arg)) {
        if (BRANCH_VALUE_FLAGS.has(arg)) {
          expectingValue = true;
        }
        continue;
      }
      if (
        arg.startsWith("--sort=") ||
        arg.startsWith("--format=") ||
        arg.startsWith("--contains=") ||
        arg.startsWith("--merged=") ||
        arg.startsWith("--no-merged=")
      ) {
        continue;
      }
      return false;
    }

    if (inListMode) {
      continue;
    }
    if (expectingValue) {
      expectingValue = false;
      continue;
    }
    return false;
  }

  return true;
}

/**
 * Strict read-only shell classifier used when an agent is in `read_only` mode.
 * Rejects redirections, command substitution, backgrounding, sensitive secret paths,
 * pipes into unknown commands, and mutating commands/flags.
 */
export function isReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("|") || trimmed.endsWith("|")) return false;
  // Reject newlines, null bytes, redirections, command substitution, chaining, and backgrounding
  if (/[\r\n\0><`$;&]|\|\||\$\(/.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split("|").map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;

  for (const seg of segments) {
    const parts = splitShellTokens(seg);
    const bin = parts[0] ? stripOuterQuotes(parts[0]) : "";
    if (!bin || !SAFE_READONLY_COMMANDS.has(bin)) {
      return false;
    }

    for (const rawArg of parts.slice(1)) {
      const arg = stripOuterQuotes(rawArg);
      if (isSensitiveFilePath(arg)) {
        return false;
      }
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0 && isSensitiveFilePath(arg.slice(eqIdx + 1))) {
        return false;
      }
    }

    if (bin === "git") {
      const sub = parts[1] ? stripOuterQuotes(parts[1]) : "";
      if (!sub || !SAFE_GIT_SUBCOMMANDS.has(sub)) {
        return false;
      }
      const gitArgs = parts.slice(2);
      for (const rawArg of gitArgs) {
        const arg = stripOuterQuotes(rawArg);
        if (
          DANGEROUS_GIT_FLAGS.has(arg) ||
          arg.startsWith("--output=") ||
          arg.startsWith("--exec=") ||
          arg.startsWith("--upload-pack=")
        ) {
          return false;
        }
      }
      if (sub === "branch" && !isSafeGitBranchInvocation(gitArgs)) {
        return false;
      }
    }

    if (
      bin === "find" &&
      parts.slice(1).some((raw) => DANGEROUS_FIND_FLAGS.has(stripOuterQuotes(raw)))
    ) {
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
