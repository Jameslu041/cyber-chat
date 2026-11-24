import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DetectedCli } from "@cyber-chat/protocol";

const execFileAsync = promisify(execFile);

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
