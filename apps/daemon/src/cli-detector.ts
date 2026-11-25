import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DetectedCli, ProviderModelInfo } from "@cyber-chat/protocol";

const execFileAsync = promisify(execFile);

const CLAUDE_CURATED_MODELS: ProviderModelInfo[] = [
  {
    id: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    vendor: "Anthropic",
    supportedEfforts: ["low", "medium", "high", "max"],
    defaultEffort: "high",
    isDefault: true,
  },
  {
    id: "claude-opus-4-7",
    displayName: "Claude Opus 4.7",
    vendor: "Anthropic",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  },
  {
    id: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    vendor: "Anthropic",
    supportedEfforts: ["low", "medium", "high", "max"],
    defaultEffort: "high",
  },
  {
    id: "claude-haiku-4-5",
    displayName: "Claude Haiku 4.5",
    vendor: "Anthropic",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
];

const MOCK_MODELS: ProviderModelInfo[] = [
  {
    id: "mock-sim-v1",
    displayName: "Mock Simulator",
    vendor: "Built-in",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    isDefault: true,
  },
];

let cachedCodexModels: { path: string; fetchedAt: number; models: ProviderModelInfo[] } | null =
  null;

function readCodexConfigDefaults(): { model?: string; effort?: string } {
  try {
    const cfgPath = path.join(os.homedir(), ".codex", "config.toml");
    if (!fs.existsSync(cfgPath)) return {};
    const content = fs.readFileSync(cfgPath, "utf8");
    const topSection = content.split(/^\s*\[/m)[0] ?? content;
    const model = topSection.match(/^\s*model\s*=\s*["']([^"']+)["']/m)?.[1]?.trim();
    const effort = topSection
      .match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m)?.[1]
      ?.trim();
    return { model, effort };
  } catch {
    return {};
  }
}

function readClaudeSettingsDefaults(): { model?: string; effort?: string } {
  try {
    const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
    if (!fs.existsSync(settingsPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    return {
      model: typeof parsed.model === "string" ? parsed.model : undefined,
      effort:
        typeof parsed.effortLevel === "string"
          ? parsed.effortLevel
          : typeof parsed.reasoningEffort === "string"
            ? parsed.reasoningEffort
            : undefined,
    };
  } catch {
    return {};
  }
}

async function probeCodexModels(resolvedPath: string): Promise<ProviderModelInfo[]> {
  if (
    cachedCodexModels &&
    cachedCodexModels.path === resolvedPath &&
    Date.now() - cachedCodexModels.fetchedAt < 60_000
  ) {
    return cachedCodexModels.models;
  }

  return new Promise<ProviderModelInfo[]>((resolve) => {
    let settled = false;
    const finish = (models: ProviderModelInfo[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore kill failures
      }
      if (models.length > 0) {
        cachedCodexModels = { path: resolvedPath, fetchedAt: Date.now(), models };
      }
      resolve(models);
    };

    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(resolvedPath, ["app-server"], {
        stdio: ["pipe", "pipe", "ignore"],
        env: process.env,
      });
    } catch {
      resolve([]);
      return;
    }

    const timer = setTimeout(() => finish([]), 2800);
    proc.on("error", () => finish([]));
    proc.on("exit", () => finish([]));

    let buf = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as {
            id?: number;
            result?: {
              data?: Array<{
                id?: string;
                model?: string;
                displayName?: string;
                hidden?: boolean;
                isDefault?: boolean;
                defaultReasoningEffort?: string;
                supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
              }>;
            };
          };
          if (msg.id === 1) {
            proc.stdin?.write(
              `${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`,
            );
            proc.stdin?.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "model/list", params: {} })}\n`,
            );
          } else if (msg.id === 2) {
            const rawList = msg.result?.data ?? [];
            const models: ProviderModelInfo[] = rawList
              .filter((m) => !m.hidden && (m.id || m.model))
              .map((m) => ({
                id: String(m.id ?? m.model),
                displayName: String(m.displayName ?? m.id ?? m.model),
                vendor: "OpenAI",
                supportedEfforts: (m.supportedReasoningEfforts ?? [])
                  .map((e) => e.reasoningEffort)
                  .filter((e): e is string => Boolean(e)),
                defaultEffort: m.defaultReasoningEffort,
                isDefault: Boolean(m.isDefault),
              }));
            finish(models);
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    proc.stdin?.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "cyber-chat-probe", title: "Cyber-Chat", version: "0.1.0" },
          capabilities: null,
        },
      })}\n`,
    );
  });
}

async function probeBinary(
  provider: DetectedCli["provider"],
  command: string,
): Promise<DetectedCli> {
  if (provider === "mock") {
    return {
      provider: "mock",
      command: "built-in",
      available: true,
      version: "builtin-sim",
      vendor: "Built-in",
      defaultModel: "mock-sim-v1",
      defaultEffort: "medium",
      models: MOCK_MODELS,
    };
  }
  try {
    const whichCmd = process.platform === "win32" ? "where" : "which";
    const { stdout: pathOut } = await execFileAsync(whichCmd, [command], { timeout: 2500 });
    const resolvedPath = pathOut.trim().split(/\r?\n/)[0]?.trim();
    if (!resolvedPath) {
      return { provider, command, available: false };
    }
    let version: string | undefined;
    try {
      const { stdout: verOut } = await execFileAsync(resolvedPath, ["--version"], {
        timeout: 3000,
      });
      version = verOut.trim().split(/\r?\n/)[0]?.trim();
    } catch {
      version = "installed";
    }

    if (provider === "codex") {
      const cfg = readCodexConfigDefaults();
      const models = await probeCodexModels(resolvedPath);
      const fallbackDefault =
        models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? cfg.model;
      const defaultModel = cfg.model ?? fallbackDefault;
      const matchedModel = models.find((m) => m.id === defaultModel);
      const defaultEffort = cfg.effort ?? matchedModel?.defaultEffort ?? "medium";
      return {
        provider,
        command,
        available: true,
        version,
        path: resolvedPath,
        vendor: "OpenAI",
        defaultModel,
        defaultEffort,
        models: models.length > 0 ? models : undefined,
      };
    }

    if (provider === "claude") {
      const cfg = readClaudeSettingsDefaults();
      return {
        provider,
        command,
        available: true,
        version,
        path: resolvedPath,
        vendor: "Anthropic",
        defaultModel: cfg.model ?? "claude-sonnet-4-6",
        defaultEffort: cfg.effort ?? "high",
        models: CLAUDE_CURATED_MODELS,
      };
    }

    return {
      provider,
      command,
      available: true,
      version,
      path: resolvedPath,
    };
  } catch {
    return { provider, command, available: false };
  }
}

export async function detectInstalledClis(): Promise<DetectedCli[]> {
  const checks = await Promise.all([
    probeBinary("codex", "codex"),
    probeBinary("claude", "claude"),
    probeBinary("acp", "cursor-agent"),
    probeBinary("acp", "agy"),
    probeBinary("mock", "mock"),
  ]);
  return checks;
}
