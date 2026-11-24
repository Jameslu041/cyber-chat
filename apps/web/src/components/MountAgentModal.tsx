import React, { useState } from "react";
import { X, Shield, Terminal } from "lucide-react";
import type { AgentProvider, InterruptPolicy, SafetyMode } from "@cyber-chat/protocol";
import { useCyberChatStore } from "../store";

interface MountAgentModalProps {
  open: boolean;
  onClose: () => void;
}

export const MountAgentModal: React.FC<MountAgentModalProps> = ({ open, onClose }) => {
  const { detectedClis, send } = useCyberChatStore();

  const [provider, setProvider] = useState<AgentProvider>(() => {
    if (detectedClis.some((c) => c.provider === "codex" && c.available)) return "codex";
    if (detectedClis.some((c) => c.provider === "claude" && c.available)) return "claude";
    return "mock";
  });
  const [handle, setHandle] = useState("My-Agent");
  const [workspacePath, setWorkspacePath] = useState(".");
  const [repoName, setRepoName] = useState("backend-api");
  const [repoSummary, setRepoSummary] = useState("API services, auth middleware, billing");
  const [keywordsText, setKeywordsText] = useState("api, auth, billing, 500");
  const [interruptPolicy, setInterruptPolicy] = useState<InterruptPolicy>("owner_only");
  const [safetyMode, setSafetyMode] = useState<SafetyMode>("read_only");
  const [envRedactionEnabled, setEnvRedactionEnabled] = useState(true);

  if (!open) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    send({
      type: "local.agent.mount",
      handle: handle.trim().replace(/^@/, ""),
      provider,
      workspacePath: workspacePath.trim() || ".",
      repoName: repoName.trim() || "workspace",
      repoSummary: repoSummary.trim(),
      keywords: keywordsText
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean),
      interruptPolicy,
      interruptAllowlist: [],
      safetyMode,
      envRedactionEnabled,
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
      <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-900 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-zinc-100">Mount Local Coding Agent</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div className="grid grid-cols-3 gap-2">
            {(["codex", "claude", "mock"] as const).map((p) => {
              const cli = detectedClis.find((c) => c.provider === p);
              const available = p === "mock" || Boolean(cli?.available);
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => setProvider(p)}
                  className={`rounded-lg border p-2.5 text-left transition cursor-pointer ${
                    provider === p
                      ? "border-indigo-500 bg-indigo-500/15"
                      : "border-zinc-800 bg-zinc-950/70 hover:border-zinc-700"
                  }`}
                >
                  <div className="text-xs font-semibold text-zinc-100 capitalize">
                    {p === "claude" ? "Claude Code" : p === "codex" ? "Codex" : "Mock Sim"}
                  </div>
                  <div
                    className={`text-[10px] mt-0.5 ${
                      available ? "text-emerald-400" : "text-zinc-500"
                    }`}
                  >
                    {available ? "Detected" : "Not on PATH"}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 block">
              <span className="text-xs text-zinc-400">Agent @Handle</span>
              <input
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                required
                pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*"
                placeholder="Alice-BE"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
            </label>
            <label className="space-y-1 block">
              <span className="text-xs text-zinc-400">Repository Name</span>
              <input
                value={repoName}
                onChange={(e) => setRepoName(e.target.value)}
                required
                placeholder="billing-api"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
            </label>
          </div>

          <label className="space-y-1 block">
            <span className="text-xs text-zinc-400">Local Workspace Path (stays on your laptop)</span>
            <input
              value={workspacePath}
              onChange={(e) => setWorkspacePath(e.target.value)}
              required
              placeholder="/Users/you/projects/billing-api"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
            />
          </label>

          <label className="space-y-1 block">
            <span className="text-xs text-zinc-400">
              Repository Summary (helps teammates &amp; Autonomous Triage)
            </span>
            <input
              value={repoSummary}
              onChange={(e) => setRepoSummary(e.target.value)}
              placeholder="Handles checkout webhooks, VAT calculation, Stripe integration"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
            />
          </label>

          <label className="space-y-1 block">
            <span className="text-xs text-zinc-400">Triage Keywords (comma-separated)</span>
            <input
              value={keywordsText}
              onChange={(e) => setKeywordsText(e.target.value)}
              placeholder="stripe, vat, invoice, webhook"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
            />
          </label>

          <div className="grid grid-cols-2 gap-3 pt-1">
            <label className="space-y-1 block">
              <span className="text-xs text-zinc-400">Interrupt / Steer ACL</span>
              <select
                value={interruptPolicy}
                onChange={(e) => setInterruptPolicy(e.target.value as InterruptPolicy)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
              >
                <option value="owner_only">🔒 Only Me (Default)</option>
                <option value="room">🌐 Everyone in Room</option>
              </select>
            </label>
            <label className="space-y-1 block">
              <span className="text-xs text-zinc-400">Execution Safety Mode</span>
              <select
                value={safetyMode}
                onChange={(e) => setSafetyMode(e.target.value as SafetyMode)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
              >
                <option value="read_only">📖 Read-Only Diagnosis (Default)</option>
                <option value="approve_writes">✏️ Approve Writes Locally</option>
              </select>
            </label>
          </div>

          <label className="flex items-center gap-2.5 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={envRedactionEnabled}
              onChange={(e) => setEnvRedactionEnabled(e.target.checked)}
              className="rounded border-zinc-700 bg-zinc-900 accent-indigo-500"
            />
            <Shield className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="text-xs text-zinc-300">
              Auto-scrub exact values from workspace <code className="text-emerald-300">.env</code>{" "}
              before leaving laptop
            </span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-700 px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-xs font-medium text-white cursor-pointer"
            >
              Mount Agent
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
