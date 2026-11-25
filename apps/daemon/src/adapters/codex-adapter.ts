import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { SafetyMode } from "@cyber-chat/protocol";
import {
  isReadOnlyShellCommand,
  type AdapterCallbacks,
  type AdapterSessionConfig,
  type AdapterTurnInput,
  type AdapterTurnResult,
  type AgentAdapter,
} from "./types.js";

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveTurnState {
  localTurnId: string;
  codexTurnId: string | null;
  safetyMode: SafetyMode;
  callbacks: AdapterCallbacks;
  text: string;
  interrupted: boolean;
  steered: boolean;
  resolve: (result: AdapterTurnResult) => void;
}

function normalizeCodexVendor(modelProvider?: string): string {
  const lower = (modelProvider ?? "").toLowerCase();
  if (!lower || lower === "openai") return "OpenAI";
  if (lower === "anthropic") return "Anthropic";
  if (lower === "google") return "Google";
  return modelProvider ?? "OpenAI";
}

export class CodexAgentAdapter implements AgentAdapter {
  readonly provider = "codex" as const;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private config: AdapterSessionConfig | null = null;
  private threadId: string | null = null;
  private nextRpcId = 1;
  private readonly pendingRpc = new Map<number, PendingRpc>();
  private activeTurn: ActiveTurnState | null = null;
  private readonly stepStartTimes = new Map<string, number>();

  async startSession(config: AdapterSessionConfig): Promise<void> {
    this.config = config;
    const childEnv: NodeJS.ProcessEnv = { ...process.env, PWD: config.workspacePath };
    delete childEnv.INIT_CWD;

    const spawnedProc = spawn("codex", ["app-server"], {
      cwd: config.workspacePath,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
    });
    this.proc = spawnedProc;

    const handleProcTermination = (errMsg: string, isError: boolean) => {
      for (const [, p] of this.pendingRpc) {
        p.reject(new Error(errMsg));
      }
      this.pendingRpc.clear();
      if (this.proc === spawnedProc) {
        this.proc = null;
        this.threadId = null;
        this.stepStartTimes.clear();
      }
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.activeTurn = null;
        turn.resolve({
          finalText: turn.text,
          status: !isError && turn.interrupted ? "interrupted" : "error",
          errorMessage: errMsg,
        });
      }
    };

    const rl = readline.createInterface({ input: spawnedProc.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        void this.handleIncomingMessage(msg);
      } catch {
        // Ignore non-JSON stderr/debug bleed
      }
    });

    spawnedProc.on("error", (err) => {
      handleProcTermination(`codex app-server error: ${err.message}`, true);
    });

    spawnedProc.on("exit", (code) => {
      handleProcTermination(`codex app-server exited unexpectedly (code ${code ?? "null"})`, false);
    });

    await this.rpcRequest("initialize", {
      clientInfo: {
        name: "cyber-chat",
        title: "Cyber-Chat",
        version: "0.1.0",
      },
      capabilities: null,
    });
    this.rpcNotify("initialized", {});

    const threadConfig: Record<string, unknown> = {};
    if (config.ownerMcp) {
      threadConfig.mcp_servers = {
        cyber_chat_owner_dm: {
          command: config.ownerMcp.command,
          args: config.ownerMcp.args,
          env: config.ownerMcp.env,
        },
      };
    }
    if (config.reasoningEffort) {
      threadConfig.model_reasoning_effort = config.reasoningEffort;
    }

    const threadRes = (await this.rpcRequest("thread/start", {
      cwd: config.workspacePath,
      ...(config.model ? { model: config.model } : {}),
      approvalPolicy: "on-request",
      sandbox: config.safetyMode === "read_only" ? "read-only" : "workspace-write",
      developerInstructions: config.systemPrompt,
      config: Object.keys(threadConfig).length > 0 ? threadConfig : null,
      ephemeral: false,
    })) as {
      thread?: { id?: string };
      model?: string;
      modelProvider?: string;
      reasoningEffort?: string;
    };

    if (!threadRes?.thread?.id) {
      throw new Error("codex app-server thread/start did not return thread.id");
    }
    this.threadId = threadRes.thread.id;
    config.onMetadata?.({
      vendor: normalizeCodexVendor(threadRes.modelProvider),
      model: threadRes.model ?? config.model,
      reasoningEffort: threadRes.reasoningEffort ?? config.reasoningEffort,
    });
  }

  async sendTurn(input: AdapterTurnInput, callbacks: AdapterCallbacks): Promise<AdapterTurnResult> {
    if (!this.config) {
      throw new Error("Codex session not started");
    }
    if (!this.proc || !this.threadId) {
      await this.startSession(this.config);
    }
    if (!this.proc || !this.threadId) {
      throw new Error("Codex session failed to restart");
    }

    return new Promise<AdapterTurnResult>((resolve) => {
      const turnState: ActiveTurnState = {
        localTurnId: input.turnId,
        codexTurnId: null,
        safetyMode: input.safetyMode,
        callbacks,
        text: "",
        interrupted: false,
        steered: false,
        resolve,
      };
      this.activeTurn = turnState;
      callbacks.onStatus?.("thinking", "Codex investigating...");

      const sandboxPolicy =
        input.safetyMode === "read_only"
          ? { type: "readOnly", networkAccess: false }
          : {
              type: "workspaceWrite",
              writableRoots: [this.config!.workspacePath],
              networkAccess: false,
              excludeTmpdirEnvVar: false,
              excludeSlashTmp: false,
            };

      const codexInput: Array<Record<string, unknown>> = [
        { type: "text", text: input.prompt, text_elements: [] },
      ];
      for (const img of input.images ?? []) {
        codexInput.push({ type: "localImage", path: img.localPath });
      }

      this.rpcRequest("turn/start", {
        threadId: this.threadId,
        input: codexInput,
        cwd: this.config!.workspacePath,
        approvalPolicy: "on-request",
        sandboxPolicy,
      })
        .then((res) => {
          const parsed = res as { turn?: { id?: string } };
          if (parsed?.turn?.id) {
            turnState.codexTurnId = parsed.turn.id;
          }
        })
        .catch((err) => {
          if (this.activeTurn === turnState) {
            this.activeTurn = null;
          }
          resolve({
            finalText: turnState.text,
            status: "error",
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        });
    });
  }

  async interrupt(turnId: string): Promise<void> {
    if (!this.activeTurn || this.activeTurn.localTurnId !== turnId) return;
    this.activeTurn.interrupted = true;
    if (this.threadId && this.activeTurn.codexTurnId) {
      await this.rpcRequest("turn/interrupt", {
        threadId: this.threadId,
        turnId: this.activeTurn.codexTurnId,
      }).catch(() => {});
    }
  }

  async tryNativeSteer(turnId: string, instruction: string): Promise<boolean> {
    if (
      !this.activeTurn ||
      this.activeTurn.localTurnId !== turnId ||
      !this.threadId ||
      !this.activeTurn.codexTurnId
    ) {
      return false;
    }
    this.activeTurn.steered = true;
    try {
      await this.rpcRequest("turn/steer", {
        threadId: this.threadId,
        expectedTurnId: this.activeTurn.codexTurnId,
        input: [{ type: "text", text: instruction, text_elements: [] }],
      });
      return true;
    } catch {
      return false;
    }
  }

  async steer(
    turnId: string,
    instruction: string,
    input: AdapterTurnInput,
    callbacks: AdapterCallbacks,
  ): Promise<AdapterTurnResult> {
    // Prefer native Codex mid-turn steering when a Codex turn is actively running
    if (await this.tryNativeSteer(turnId, instruction)) {
      // Native steer continues inside the already-running turn promise
      return { finalText: "", status: "steered" };
    }
    await this.interrupt(turnId);
    return this.sendTurn(input, callbacks);
  }

  async dispose(): Promise<void> {
    if (this.proc && !this.proc.killed) {
      this.proc.kill("SIGTERM");
    }
    this.proc = null;
    this.threadId = null;
  }

  private rpcRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.proc) {
      return Promise.reject(new Error("codex app-server process not running"));
    }
    const id = this.nextRpcId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      this.pendingRpc.set(id, { resolve, reject });
      this.proc!.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  private rpcNotify(method: string, params: Record<string, unknown>): void {
    if (!this.proc) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private rpcRespond(id: unknown, result: Record<string, unknown>): void {
    if (!this.proc) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  private async handleIncomingMessage(msg: Record<string, unknown>): Promise<void> {
    // 1. Response to one of our outgoing JSON-RPC requests
    if (msg.id !== undefined && msg.method === undefined) {
      const idNum = Number(msg.id);
      const pending = this.pendingRpc.get(idNum);
      if (pending) {
        this.pendingRpc.delete(idNum);
        if (msg.error) {
          const errObj = msg.error as { message?: string };
          pending.reject(new Error(errObj.message ?? "Codex JSON-RPC error"));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    const method = typeof msg.method === "string" ? msg.method : "";
    const params = (msg.params ?? {}) as Record<string, unknown>;

    // 2. Server-initiated approval requests (have both id and method)
    if (msg.id !== undefined && method) {
      await this.handleServerRequest(msg.id, method, params);
      return;
    }

    // 3. Server notifications
    const turn = this.activeTurn;
    if (!turn) return;

    if (method === "turn/started") {
      const t = params.turn as { id?: string } | undefined;
      if (t?.id) turn.codexTurnId = t.id;
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        turn.text += delta;
        turn.callbacks.onStatus?.("streaming", "Writing response...");
        turn.callbacks.onTextDelta(delta);
      }
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = params.item as Record<string, unknown> | undefined;
      if (!item) return;
      const itemType = String(item.type ?? "");
      const itemId = String(item.id ?? `item_${Date.now()}`);

      if (itemType === "agentMessage" && method === "item/completed") {
        // Fallback if text wasn't streamed via deltas
        const full = typeof item.text === "string" ? item.text : "";
        if (full && !turn.text) {
          turn.text = full;
          turn.callbacks.onTextDelta(full);
        }
        return;
      }

      if (itemType === "commandExecution" || itemType === "fileChange" || itemType === "mcpToolCall") {
        const now = Date.now();
        if (method === "item/started") {
          this.stepStartTimes.set(itemId, now);
        }
        const startedAt = this.stepStartTimes.get(itemId) ?? now;
        const summary =
          itemType === "commandExecution"
            ? `Run: ${String(item.command ?? "shell command").slice(0, 180)}`
            : itemType === "fileChange"
              ? `Edit files (${Array.isArray(item.changes) ? item.changes.length : 1} change(s))`
              : `MCP: ${String(item.tool ?? item.name ?? "tool")}`;
        turn.callbacks.onActivity({
          stepId: itemId,
          toolName: itemType,
          summary,
          status: method === "item/started" ? "running" : "done",
          startedAt,
          durationMs: method === "item/completed" ? Math.max(0, now - startedAt) : undefined,
        });
      }
      return;
    }

    if (method === "turn/completed") {
      const t = params.turn as { status?: string; error?: { message?: string } | null } | undefined;
      this.activeTurn = null;
      const codexStatus = t?.status ?? "completed";
      const status = turn.interrupted
        ? "interrupted"
        : codexStatus === "failed"
          ? "error"
          : "completed";
      turn.resolve({
        finalText: turn.text,
        status,
        errorMessage: t?.error?.message,
      });
    }
  }

  private async handleServerRequest(
    id: unknown,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) {
      this.rpcRespond(id, { decision: "decline" });
      return;
    }

    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      const command = String(params.command ?? "");
      if (turn.safetyMode === "read_only") {
        if (isReadOnlyShellCommand(command)) {
          this.rpcRespond(id, { decision: "accept" });
        } else {
          this.rpcRespond(id, { decision: "decline" });
        }
        return;
      }

      turn.callbacks.onStatus?.("waiting_approval", "Waiting for owner command approval...");
      const res = await turn.callbacks.requestApproval({
        toolName: "ShellCommand",
        summary: `Execute: ${command.slice(0, 180)}`,
        inputPreview: command,
      });
      this.rpcRespond(id, { decision: res.approved ? "accept" : "decline" });
      return;
    }

    if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      if (turn.safetyMode === "read_only") {
        this.rpcRespond(id, { decision: "decline" });
        return;
      }

      turn.callbacks.onStatus?.("waiting_approval", "Waiting for owner file-edit approval...");
      const reason = String(params.reason ?? "Modify workspace file");
      const res = await turn.callbacks.requestApproval({
        toolName: "FileChange",
        summary: reason.slice(0, 180),
        inputPreview: JSON.stringify(params, null, 2).slice(0, 2000),
      });
      this.rpcRespond(id, { decision: res.approved ? "accept" : "decline" });
      return;
    }

    // Default safe decline for any unhandled interactive server requests
    this.rpcRespond(id, { decision: "decline" });
  }
}
