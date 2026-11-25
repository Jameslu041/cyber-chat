import React, { useEffect, useRef, useState } from "react";
import {
  X,
  Shield,
  Terminal,
  FolderOpen,
  ArrowUp,
  Home,
  GitBranch,
  Check,
  Loader2,
  Cpu,
  Zap,
} from "lucide-react";
import type {
  AgentProvider,
  InterruptPolicy,
  SafetyMode,
  SavedAgentPreset,
} from "@cyber-chat/protocol";
import { useCyberChatStore } from "../store";

interface MountAgentModalProps {
  open: boolean;
  onClose: () => void;
}

export const MountAgentModal: React.FC<MountAgentModalProps> = ({ open, onClose }) => {
  const { detectedClis, savedPresets, room, memberId, dirListings, dirPicks, send } =
    useCyberChatStore();

  const [provider, setProvider] = useState<AgentProvider>("mock");
  const [model, setModel] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState("");
  const [handle, setHandle] = useState("My-Agent");
  const [workspacePath, setWorkspacePath] = useState("");
  const [repoName, setRepoName] = useState("");
  const [repoSummary, setRepoSummary] = useState("API services, auth middleware, billing");
  const [keywordsText, setKeywordsText] = useState("api, auth, billing, 500");
  const [interruptPolicy, setInterruptPolicy] = useState<InterruptPolicy>("owner_only");
  const [interruptAllowlist, setInterruptAllowlist] = useState<string[]>([]);
  const [safetyMode, setSafetyMode] = useState<SafetyMode>("read_only");
  const [envRedactionEnabled, setEnvRedactionEnabled] = useState(true);

  const [dirBrowserOpen, setDirBrowserOpen] = useState(false);
  const [dirReqId, setDirReqId] = useState<string | null>(null);
  const [pickReqId, setPickReqId] = useState<string | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const skipProviderResetRef = useRef(false);

  const selectedCli =
    detectedClis.find((c) => c.provider === provider && c.available) ??
    detectedClis.find((c) => c.provider === provider);
  const availableModels = selectedCli?.models ?? [];
  const selectedModelInfo = availableModels.find((m) => m.id === model);
  const effortChoices =
    selectedModelInfo && selectedModelInfo.supportedEfforts.length > 0
      ? selectedModelInfo.supportedEfforts
      : provider === "codex"
        ? ["low", "medium", "high", "xhigh", "max", "ultra"]
        : provider === "claude"
          ? ["low", "medium", "high", "xhigh", "max"]
          : ["low", "medium", "high"];

  useEffect(() => {
    if (!open) return;
    setDirBrowserOpen(false);
    setPickReqId(null);
    setPickError(null);
    if (detectedClis.some((c) => c.provider === "codex" && c.available)) {
      setProvider("codex");
    } else if (detectedClis.some((c) => c.provider === "claude" && c.available)) {
      setProvider("claude");
    } else {
      setProvider("mock");
    }
  }, [open, detectedClis]);

  useEffect(() => {
    if (!open) return;
    if (skipProviderResetRef.current) {
      skipProviderResetRef.current = false;
      return;
    }
    const cli =
      detectedClis.find((c) => c.provider === provider && c.available) ??
      detectedClis.find((c) => c.provider === provider);
    const defaultMod = cli?.defaultModel ?? cli?.models?.[0]?.id ?? "";
    setModel(defaultMod);
    const modInfo = cli?.models?.find((m) => m.id === defaultMod);
    setReasoningEffort(cli?.defaultEffort ?? modInfo?.defaultEffort ?? "");
  }, [open, provider, detectedClis]);

  const pickResult = pickReqId ? dirPicks[pickReqId] : undefined;
  useEffect(() => {
    if (!pickResult) return;
    if (pickResult.error) {
      setPickError(pickResult.error);
    } else if (!pickResult.canceled && pickResult.selectedPath) {
      setWorkspacePath(pickResult.selectedPath);
      if (pickResult.suggestedRepoName) {
        setRepoName(pickResult.suggestedRepoName);
      }
      setDirBrowserOpen(false);
      setPickError(null);
    }
    setPickReqId(null);
  }, [pickResult]);

  if (!open) return null;

  const currentListing = dirReqId ? dirListings[dirReqId] : undefined;
  const otherMembers = (room?.members ?? []).filter((m) => m.memberId !== memberId);
  const isPickingNative = Boolean(pickReqId && !pickResult);

  const handleNativePick = () => {
    if (isPickingNative) return;
    const reqId = `pick_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setPickError(null);
    setPickReqId(reqId);
    send({
      type: "local.fs.pick_dir",
      requestId: reqId,
      initialPath: workspacePath.trim() || undefined,
    });
  };

  const requestDirListing = (targetPath?: string) => {
    const reqId = `dir_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setDirReqId(reqId);
    send({
      type: "local.fs.list_dirs",
      requestId: reqId,
      targetPath,
    });
  };

  const toggleDirBrowser = () => {
    const next = !dirBrowserOpen;
    setDirBrowserOpen(next);
    if (next) {
      const initial = workspacePath.trim();
      requestDirListing(initial && initial !== "." ? initial : undefined);
    }
  };

  const applyPreset = (preset: SavedAgentPreset) => {
    skipProviderResetRef.current = true;
    setProvider(preset.provider === "acp" ? "mock" : preset.provider);
    setModel(preset.model ?? "");
    setReasoningEffort(preset.reasoningEffort ?? "");
    setHandle(preset.handle);
    setWorkspacePath(preset.workspacePath);
    setRepoName(preset.repoName);
    setRepoSummary(preset.repoSummary);
    setKeywordsText(preset.keywords.join(", "));
    setInterruptPolicy(preset.interruptPolicy);
    setInterruptAllowlist(preset.interruptAllowlist);
    setSafetyMode(preset.safetyMode);
    setEnvRedactionEnabled(preset.envRedactionEnabled);
  };

  const handleModelChange = (nextModel: string) => {
    setModel(nextModel);
    const info = availableModels.find((m) => m.id === nextModel);
    if (info && info.supportedEfforts.length > 0 && !info.supportedEfforts.includes(reasoningEffort)) {
      setReasoningEffort(info.defaultEffort ?? info.supportedEfforts[0] ?? "");
    }
  };

  const toggleAllowlistMember = (targetMemberId: string) => {
    setInterruptAllowlist((prev) =>
      prev.includes(targetMemberId)
        ? prev.filter((id) => id !== targetMemberId)
        : [...prev, targetMemberId],
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedPath = workspacePath.trim() || (provider === "mock" ? "." : "");
    if (!trimmedPath) return;
    send({
      type: "local.agent.mount",
      handle: handle.trim().replace(/^@/, ""),
      provider,
      model: model.trim() || undefined,
      reasoningEffort: reasoningEffort.trim() || undefined,
      workspacePath: trimmedPath,
      repoName: repoName.trim() || "workspace",
      repoSummary: repoSummary.trim(),
      keywords: keywordsText
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean),
      interruptPolicy,
      interruptAllowlist: interruptPolicy === "allowlist" ? interruptAllowlist : [],
      safetyMode,
      envRedactionEnabled,
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
      <div className="w-full max-w-lg max-h-[92vh] flex flex-col rounded-xl border border-zinc-800 bg-zinc-900 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4 shrink-0">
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

        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto">
          {savedPresets.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] text-zinc-400">Load Saved Preset:</div>
              <div className="flex flex-wrap gap-1.5">
                {savedPresets.map((preset) => (
                  <button
                    key={preset.presetId}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    className="rounded-md border border-zinc-800 bg-zinc-950 hover:border-indigo-500/60 px-2.5 py-1 text-[11px] font-mono text-zinc-200 cursor-pointer"
                  >
                    @{preset.handle} · {preset.repoName}
                    {preset.model ? ` · ${preset.model}` : ""}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Provider selector */}
          <div className="grid grid-cols-3 gap-2">
            {(["codex", "claude", "mock"] as const).map((p) => {
              const cli = detectedClis.find((c) => c.provider === p);
              const available = p === "mock" || Boolean(cli?.available);
              const vendorLabel =
                cli?.vendor ?? (p === "codex" ? "OpenAI" : p === "claude" ? "Anthropic" : "Built-in");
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
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-semibold text-zinc-100">
                      {p === "claude" ? "Claude Code" : p === "codex" ? "Codex" : "Mock Sim"}
                    </span>
                    <span className="text-[9.5px] text-zinc-400">{vendorLabel}</span>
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

          {/* Model + Reasoning Effort */}
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 block">
              <span className="text-xs text-zinc-400 inline-flex items-center gap-1">
                <Cpu className="w-3 h-3 text-indigo-400" />
                Model ({selectedCli?.vendor ?? "CLI"})
              </span>
              {availableModels.length > 0 ? (
                <select
                  value={model}
                  onChange={(e) => handleModelChange(e.target.value)}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="">CLI Default</option>
                  {availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName} ({m.id})
                    </option>
                  ))}
                  {model && !availableModels.some((m) => m.id === model) && (
                    <option value={model}>{model}</option>
                  )}
                </select>
              ) : (
                <input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="CLI default model"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
                />
              )}
            </label>

            <label className="space-y-1 block">
              <span className="text-xs text-zinc-400 inline-flex items-center gap-1">
                <Zap className="w-3 h-3 text-amber-400" />
                Reasoning Effort
              </span>
              <select
                value={reasoningEffort}
                onChange={(e) => setReasoningEffort(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
              >
                <option value="">Default</option>
                {effortChoices.map((eff) => (
                  <option key={eff} value={eff}>
                    {eff}
                  </option>
                ))}
              </select>
            </label>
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

          {/* Local Workspace Path with Native Finder Picker */}
          <div className="space-y-2">
            <span className="text-xs text-zinc-400 block">
              Local Workspace Path (stays on your laptop)
            </span>
            <div className="flex items-center gap-2">
              <input
                value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)}
                required={provider !== "mock"}
                placeholder={
                  provider === "mock"
                    ? "Optional for Mock Sim (defaults to .)"
                    : "/Users/you/projects/repo — click Choose Folder"
                }
                className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={handleNativePick}
                disabled={isPickingNative}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 disabled:opacity-50 px-3 py-2 text-xs font-medium text-indigo-200 cursor-pointer shrink-0"
              >
                {isPickingNative ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FolderOpen className="w-3.5 h-3.5 text-indigo-300" />
                )}
                {isPickingNative ? "Opening..." : "Choose Folder..."}
              </button>
              <button
                type="button"
                onClick={toggleDirBrowser}
                title="Toggle inline directory tree"
                className="rounded-lg border border-zinc-700 bg-zinc-950 hover:border-zinc-600 px-2.5 py-2 text-[11px] text-zinc-400 hover:text-zinc-200 cursor-pointer shrink-0"
              >
                Tree
              </button>
            </div>

            {pickError && (
              <p className="text-[11px] text-amber-300">
                Native picker unavailable ({pickError}) — use Tree or paste path directly.
              </p>
            )}

            {dirBrowserOpen && (
              <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-mono text-zinc-300 truncate">
                      {currentListing?.currentPath ?? "Loading..."}
                    </span>
                    {currentListing?.isGitRepo && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5 text-[9.5px] text-emerald-300 shrink-0">
                        <GitBranch className="w-2.5 h-2.5" />
                        git
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={!currentListing?.parentPath}
                      onClick={() =>
                        currentListing?.parentPath && requestDirListing(currentListing.parentPath)
                      }
                      title="Parent directory"
                      className="rounded border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 p-1 text-zinc-300 cursor-pointer"
                    >
                      <ArrowUp className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => requestDirListing("~")}
                      title="Home directory (~)"
                      className="rounded border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 p-1 text-zinc-300 cursor-pointer"
                    >
                      <Home className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => requestDirListing(undefined)}
                      title="Daemon working directory"
                      className="rounded border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300 cursor-pointer"
                    >
                      CWD
                    </button>
                    {currentListing && (
                      <button
                        type="button"
                        onClick={() => {
                          setWorkspacePath(currentListing.currentPath);
                          setRepoName(currentListing.suggestedRepoName);
                          setDirBrowserOpen(false);
                        }}
                        className="inline-flex items-center gap-1 rounded bg-indigo-600 hover:bg-indigo-500 px-2 py-0.5 text-[10px] font-medium text-white cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                        Use This Folder
                      </button>
                    )}
                  </div>
                </div>

                {currentListing?.error && (
                  <p className="text-[11px] text-rose-300">{currentListing.error}</p>
                )}

                <div className="max-h-36 overflow-y-auto space-y-0.5 border-t border-zinc-800/80 pt-1.5">
                  {currentListing && currentListing.entries.length === 0 ? (
                    <p className="text-[11px] text-zinc-500 px-1.5 py-1">No subdirectories</p>
                  ) : (
                    currentListing?.entries.map((entry) => (
                      <div
                        key={entry.path}
                        className="flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-zinc-900 text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setWorkspacePath(entry.path);
                            setRepoName(entry.name);
                            requestDirListing(entry.path);
                          }}
                          className="flex items-center gap-1.5 min-w-0 flex-1 text-left text-zinc-200 cursor-pointer"
                        >
                          <FolderOpen className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                          <span className="truncate font-mono text-[11px]">{entry.name}</span>
                          {entry.isGitRepo && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1 py-0.2 text-[9px] text-emerald-300 shrink-0">
                              git
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setWorkspacePath(entry.path);
                            setRepoName(entry.name);
                            setDirBrowserOpen(false);
                          }}
                          className="rounded border border-zinc-700 hover:border-indigo-500 px-1.5 py-0.5 text-[10px] text-zinc-300 cursor-pointer shrink-0"
                        >
                          Select
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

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
                <option value="allowlist">👥 Selected Teammates (Allowlist)</option>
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

          {interruptPolicy === "allowlist" && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3 space-y-1.5">
              <div className="text-[11px] font-medium text-zinc-300">
                Allowlisted Teammates (can interrupt/steer)
              </div>
              {otherMembers.length === 0 ? (
                <p className="text-[11px] text-zinc-500">
                  Join a room first or select teammates later in the sidebar.
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {otherMembers.map((m) => (
                    <label
                      key={m.memberId}
                      className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={interruptAllowlist.includes(m.memberId)}
                        onChange={() => toggleAllowlistMember(m.memberId)}
                        className="rounded border-zinc-700 bg-zinc-950 accent-indigo-500"
                      />
                      <span>{m.displayName}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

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
