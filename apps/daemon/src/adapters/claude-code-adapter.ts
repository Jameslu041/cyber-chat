import crypto from "node:crypto";
import { query } from "@anthropic-ai/claude-agent-sdk";
import {
  READONLY_CLAUDE_TOOLS,
  isReadOnlyShellCommand,
  type AdapterCallbacks,
  type AdapterSessionConfig,
  type AdapterTurnInput,
  type AdapterTurnResult,
  type AgentAdapter,
} from "./types.js";

export class ClaudeCodeAgentAdapter implements AgentAdapter {
  readonly provider = "claude" as const;

  private config: AdapterSessionConfig | null = null;
  private sessionId: string | undefined;
  private activeAbort: AbortController | null = null;
  private activeTurnId: string | null = null;
  private steered = false;

  async startSession(config: AdapterSessionConfig): Promise<void> {
    this.config = config;
    this.sessionId = undefined;
  }

  async sendTurn(input: AdapterTurnInput, callbacks: AdapterCallbacks): Promise<AdapterTurnResult> {
    if (!this.config) {
      throw new Error("Claude Code session not started");
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.activeTurnId = input.turnId;
    this.steered = false;

    let accumulatedText = "";
    callbacks.onStatus?.("thinking", "Claude Code investigating...");

    const mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> = {};
    if (this.config.ownerMcp) {
      mcpServers.cyber_chat_owner_dm = {
        command: this.config.ownerMcp.command,
        args: this.config.ownerMcp.args,
        env: this.config.ownerMcp.env,
      };
    }

    try {
      const stream = query({
        prompt: input.prompt,
        options: {
          cwd: this.config.workspacePath,
          systemPrompt: input.systemPrompt,
          permissionMode: "default",
          includePartialMessages: true,
          abortController,
          resume: this.sessionId,
          mcpServers: Object.keys(mcpServers).length > 0 ? mcpServers : undefined,
          canUseTool: async (toolName, toolInput) => {
            const stepId = `step_${crypto.randomUUID().slice(0, 8)}`;
            const startedAt = Date.now();
            const preview = JSON.stringify(toolInput, null, 2).slice(0, 2000);
            const summary = summarizeClaudeTool(toolName, toolInput as Record<string, unknown>);

            // Always allow read-only tools & the private owner DM escalation tool
            if (READONLY_CLAUDE_TOOLS.has(toolName)) {
              callbacks.onActivity({
                stepId,
                toolName,
                summary,
                status: "done",
                startedAt,
              });
              return { behavior: "allow", updatedInput: toolInput };
            }

            // Read-only safe Bash commands allowed in read_only mode
            if (toolName === "Bash") {
              const cmd = String((toolInput as { command?: string }).command ?? "");
              if (isReadOnlyShellCommand(cmd)) {
                callbacks.onActivity({
                  stepId,
                  toolName: "Bash (read-only)",
                  summary,
                  status: "done",
                  startedAt,
                });
                return { behavior: "allow", updatedInput: toolInput };
              }
            }

            if (input.safetyMode === "read_only") {
              callbacks.onActivity({
                stepId,
                toolName,
                summary: `${summary} (blocked: Read-Only mode)`,
                status: "denied",
                startedAt,
              });
              return {
                behavior: "deny",
                message:
                  "Agent is in Read-Only Diagnosis mode. Do not modify files or run mutating commands; instead describe the root cause and include a suggested patch in Markdown.",
              };
            }

            // Approve-Writes mode: pause and ask ONLY the owner's local UI
            callbacks.onStatus?.("waiting_approval", `Waiting for owner approval on ${toolName}...`);
            callbacks.onActivity({
              stepId,
              toolName,
              summary: `${summary} (awaiting owner approval)`,
              status: "running",
              startedAt,
            });
            const decision = await callbacks.requestApproval({
              toolName,
              summary,
              inputPreview: preview,
            });
            callbacks.onActivity({
              stepId,
              toolName,
              summary: decision.approved
                ? `${summary} (approved)`
                : `${summary} (denied: ${decision.reason ?? "owner rejected"})`,
              status: decision.approved ? "done" : "denied",
              startedAt,
              durationMs: Date.now() - startedAt,
            });

            if (decision.approved) {
              return { behavior: "allow", updatedInput: toolInput };
            }
            return {
              behavior: "deny",
              message: decision.reason ?? "Owner denied this action.",
            };
          },
        },
      });

      for await (const rawMessage of stream) {
        const msg = rawMessage as unknown as Record<string, unknown>;

        if (typeof msg.session_id === "string" && msg.session_id) {
          this.sessionId = msg.session_id;
        }

        // Incremental text delta from stream_event
        if (msg.type === "stream_event") {
          const event = msg.event as Record<string, unknown> | undefined;
          const delta = event?.delta as Record<string, unknown> | undefined;
          if (event?.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
            accumulatedText += delta.text;
            callbacks.onStatus?.("streaming", "Writing response...");
            callbacks.onTextDelta(delta.text);
          }
          continue;
        }

        if (msg.type === "assistant") {
          const messageObj = msg.message as { content?: Array<Record<string, unknown>> } | undefined;
          const blocks = messageObj?.content ?? [];
          for (const block of blocks) {
            if (block.type === "text" && typeof block.text === "string" && !accumulatedText) {
              accumulatedText += block.text;
              callbacks.onTextDelta(block.text);
            }
          }
          continue;
        }

        if (msg.type === "result") {
          if (typeof msg.result === "string" && msg.result && !accumulatedText) {
            accumulatedText = msg.result;
            callbacks.onTextDelta(msg.result);
          }
        }
      }

      return { finalText: accumulatedText, status: "completed" };
    } catch (err) {
      if (abortController.signal.aborted) {
        return {
          finalText: accumulatedText,
          status: this.steered ? "steered" : "interrupted",
        };
      }
      return {
        finalText: accumulatedText,
        status: "error",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
        this.activeTurnId = null;
      }
    }
  }

  async interrupt(turnId: string): Promise<void> {
    if (this.activeTurnId === turnId && this.activeAbort) {
      this.steered = false;
      this.activeAbort.abort();
    }
  }

  async steer(
    turnId: string,
    instruction: string,
    input: AdapterTurnInput,
    callbacks: AdapterCallbacks,
  ): Promise<AdapterTurnResult> {
    if (this.activeTurnId === turnId && this.activeAbort) {
      this.steered = true;
      this.activeAbort.abort();
      await new Promise((r) => setTimeout(r, 80));
    }
    return this.sendTurn(
      {
        ...input,
        prompt: `${input.prompt}\n\n[MID-TURN STEER]: ${instruction}`,
      },
      callbacks,
    );
  }

  async dispose(): Promise<void> {
    this.activeAbort?.abort();
  }
}

function summarizeClaudeTool(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "Read" && typeof input.file_path === "string") {
    return `Read ${input.file_path}`;
  }
  if (toolName === "Grep" && typeof input.pattern === "string") {
    return `Grep "${input.pattern}"`;
  }
  if (toolName === "Glob" && typeof input.pattern === "string") {
    return `Glob ${input.pattern}`;
  }
  if (toolName === "Bash" && typeof input.command === "string") {
    return `Bash: ${input.command.slice(0, 140)}`;
  }
  if ((toolName === "Edit" || toolName === "Write") && typeof input.file_path === "string") {
    return `${toolName} ${input.file_path}`;
  }
  return `${toolName}`;
}
