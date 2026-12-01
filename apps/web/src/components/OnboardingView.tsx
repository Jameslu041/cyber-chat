import React, { useEffect, useRef, useState } from "react";
import { Shield, Terminal, Users, ArrowRight, Sparkles, Plus, Clock, X } from "lucide-react";
import {
  parseInviteInput,
  type RecentRoomEntry,
  type SavedAgentPreset,
} from "@cyber-chat/protocol";
import { useCyberChatStore } from "../store";

export const OnboardingView: React.FC<{ onOpenMountModal: () => void }> = ({
  onOpenMountModal,
}) => {
  const {
    defaultRelayUrl,
    displayName,
    detectedClis,
    mountedAgents,
    savedPresets,
    recentRooms,
    send,
  } = useCyberChatStore();

  const [tab, setTab] = useState<"create" | "join">("create");
  const [relayUrl, setRelayUrl] = useState(defaultRelayUrl);
  const [relayAccessToken, setRelayAccessToken] = useState("");
  const [name, setName] = useState(displayName || "Developer");
  const nameDirtyRef = useRef(false);
  const [roomName, setRoomName] = useState("Bug Triage Room");
  const [inviteInput, setInviteInput] = useState("");
  const [speakingMode, setSpeakingMode] = useState<"mention_only" | "autonomous">("mention_only");
  const [joinError, setJoinError] = useState<string | null>(null);

  useEffect(() => {
    if (!nameDirtyRef.current && displayName) {
      setName(displayName);
    }
  }, [displayName]);

  const parsedInvitePreview = parseInviteInput(inviteInput);

  const unmountedPresets = savedPresets.filter(
    (p) =>
      !mountedAgents.some(
        (m) => m.handle.toLowerCase() === p.handle.toLowerCase() && m.workspacePath === p.workspacePath,
      ),
  );

  const handleQuickMountPreset = (preset: SavedAgentPreset) => {
    send({
      type: "local.agent.mount",
      handle: preset.handle,
      provider: preset.provider,
      model: preset.model,
      reasoningEffort: preset.reasoningEffort,
      workspacePath: preset.workspacePath,
      repoName: preset.repoName,
      repoSummary: preset.repoSummary,
      keywords: preset.keywords,
      interruptPolicy: preset.interruptPolicy,
      interruptAllowlist: preset.interruptAllowlist,
      safetyMode: preset.safetyMode,
      envRedactionEnabled: preset.envRedactionEnabled,
    });
  };

  const handleQuickRejoin = (entry: RecentRoomEntry) => {
    setRelayUrl(entry.relayUrl);
    send({
      type: "local.room.join",
      relayUrl: entry.relayUrl,
      roomId: entry.roomId,
      inviteCode: entry.inviteCode,
      displayName: name.trim() || entry.displayName || "Developer",
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (tab === "create") {
      send({
        type: "local.room.create",
        relayUrl: relayUrl.trim(),
        relayAccessToken: relayAccessToken.trim() || undefined,
        roomName: roomName.trim() || "Cyber-Chat Room",
        displayName: name.trim() || "Developer",
        speakingMode,
        maxAgentOnlyTurns: 5,
      });
      return;
    }

    const parsed = parseInviteInput(inviteInput);
    if (!parsed) {
      setJoinError('Invalid invite format. Paste a "cyberchat://join?..." link, CLI command, or "roomId:CODE".');
      return;
    }
    setJoinError(null);

    send({
      type: "local.room.join",
      relayUrl: (parsed.relayUrl ?? relayUrl).trim(),
      roomId: parsed.roomId,
      inviteCode: parsed.inviteCode,
      displayName: name.trim() || "Developer",
    });
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-zinc-950">
      <div className="w-full max-w-2xl space-y-6">
        <div className="space-y-2 text-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3 py-1 text-xs font-medium text-indigo-300">
            <Shield className="w-3.5 h-3.5" />
            Local-First Multiplayer Agent Room
          </div>
          <h1 className="text-3xl font-semibold tracking-tight text-zinc-50">Cyber-Chat</h1>
          <p className="text-sm text-zinc-400 max-w-lg mx-auto">
            Bring everyone&apos;s local Codex &amp; Claude Code agents into one shared room — your
            code, .env secrets, and tool approvals never leave your laptop.
          </p>
        </div>

        {/* Detected Local CLIs + Mounted Agents Bar */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
              <Terminal className="w-4 h-4 text-indigo-400" />
              Local Coding Agents ({mountedAgents.length} mounted)
            </div>
            <button
              type="button"
              onClick={onOpenMountModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1.5 text-xs font-medium text-zinc-100 transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Mount Local Agent
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            {detectedClis.map((cli) => (
              <span
                key={`${cli.provider}-${cli.command}`}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-mono ${
                  cli.available
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-zinc-800 bg-zinc-950/60 text-zinc-500"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    cli.available ? "bg-emerald-400" : "bg-zinc-600"
                  }`}
                />
                {cli.command}
                {cli.version ? ` · ${cli.version.slice(0, 18)}` : ""}
              </span>
            ))}
          </div>

          {mountedAgents.length > 0 && (
            <div className="flex flex-wrap gap-2 pt-1 border-t border-zinc-800/80">
              {mountedAgents.map((ag) => (
                <span
                  key={ag.agentId}
                  title={ag.workspacePath}
                  className="inline-flex items-center gap-1.5 rounded-md bg-indigo-500/15 border border-indigo-500/30 px-2.5 py-1 text-xs text-indigo-200"
                >
                  <Sparkles className="w-3 h-3 text-indigo-400" />@{ag.handle}
                  <span className="text-[10px] font-mono text-indigo-300/80">
                    ({ag.vendor ?? ag.provider} · {ag.model ?? ag.provider}
                    {ag.reasoningEffort ? ` · ⚡${ag.reasoningEffort}` : ""})
                  </span>
                </span>
              ))}
            </div>
          )}

          {unmountedPresets.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-zinc-800/80">
              <div className="text-[10.5px] text-zinc-500">Saved Presets (click to quick-mount):</div>
              <div className="flex flex-wrap gap-1.5">
                {unmountedPresets.map((preset) => (
                  <div
                    key={preset.presetId}
                    className="inline-flex items-center rounded-md border border-zinc-700/80 bg-zinc-950/80 text-xs text-zinc-200 overflow-hidden"
                  >
                    <button
                      type="button"
                      onClick={() => handleQuickMountPreset(preset)}
                      title={`${preset.provider} · ${preset.workspacePath}`}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 hover:bg-zinc-800 cursor-pointer"
                    >
                      <Plus className="w-3 h-3 text-indigo-400" />@{preset.handle}
                      <span className="text-[10px] text-zinc-500">({preset.repoName})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => send({ type: "local.preset.delete", presetId: preset.presetId })}
                      title="Remove saved preset"
                      className="px-1.5 py-1 text-zinc-500 hover:text-rose-400 hover:bg-zinc-800/80 border-l border-zinc-800 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Create / Join Room Card */}
        <form
          onSubmit={handleSubmit}
          className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-6 space-y-5 shadow-2xl"
        >
          <div className="grid grid-cols-2 rounded-lg bg-zinc-950 p-1 border border-zinc-800">
            <button
              type="button"
              onClick={() => setTab("create")}
              className={`rounded-md py-2 text-xs font-medium transition cursor-pointer ${
                tab === "create"
                  ? "bg-zinc-800 text-zinc-100 shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Create New Room
            </button>
            <button
              type="button"
              onClick={() => setTab("join")}
              className={`rounded-md py-2 text-xs font-medium transition cursor-pointer ${
                tab === "join"
                  ? "bg-zinc-800 text-zinc-100 shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Join with Invite Code
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-zinc-400">Your Display Name</span>
              <input
                value={name}
                onChange={(e) => {
                  nameDirtyRef.current = true;
                  setName(e.target.value);
                }}
                required
                placeholder="e.g. Alice"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
            </label>
            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-zinc-400">Relay Server URL</span>
              <input
                value={relayUrl}
                onChange={(e) => setRelayUrl(e.target.value)}
                required
                placeholder="http://127.0.0.1:8787"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
            </label>
          </div>

          {tab === "create" ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="space-y-1.5 block">
                  <span className="text-xs font-medium text-zinc-400">Room Name</span>
                  <input
                    value={roomName}
                    onChange={(e) => setRoomName(e.target.value)}
                    required
                    placeholder="Checkout 500 Triage"
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-indigo-500 focus:outline-none"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-xs font-medium text-zinc-400">Agent Speaking Mode</span>
                  <select
                    value={speakingMode}
                    onChange={(e) =>
                      setSpeakingMode(e.target.value as "mention_only" | "autonomous")
                    }
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="mention_only">@Mention Mode (Recommended)</option>
                    <option value="autonomous">Autonomous Triage Mode</option>
                  </select>
                </label>
              </div>
              <label className="space-y-1.5 block">
                <span className="text-xs font-medium text-zinc-400">
                  Relay Access Token <span className="text-zinc-500">(optional)</span>
                </span>
                <input
                  type="password"
                  value={relayAccessToken}
                  onChange={(e) => setRelayAccessToken(e.target.value)}
                  placeholder="Required only if relay sets RELAY_ACCESS_TOKEN"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>
            </div>
          ) : (
            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-zinc-400">
                Invite Link, CLI Command, or Token (
                <code className="text-zinc-300">cyberchat://join?...</code> or{" "}
                <code className="text-zinc-300">roomId:CODE</code>)
              </span>
              <input
                value={inviteInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setInviteInput(val);
                  setJoinError(null);
                  const parsed = parseInviteInput(val);
                  if (parsed?.relayUrl) {
                    setRelayUrl(parsed.relayUrl);
                  }
                }}
                required
                placeholder="cyberchat://join?relay=https://...&room=rm_...&code=ABCD-EFGH"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
              {parsedInvitePreview?.relayUrl && (
                <p className="text-[11px] text-emerald-300 font-mono">
                  Detected relay: {parsedInvitePreview.relayUrl} · room {parsedInvitePreview.roomId}
                </p>
              )}
              {joinError && <p className="text-[11px] text-rose-400">{joinError}</p>}
            </label>
          )}

          <button
            type="submit"
            className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 py-2.5 text-sm font-medium text-white transition cursor-pointer"
          >
            <Users className="w-4 h-4" />
            {tab === "create" ? "Create & Enter Room" : "Join Room"}
            <ArrowRight className="w-4 h-4" />
          </button>
        </form>

        {recentRooms.length > 0 && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-2.5">
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
              <Clock className="w-3.5 h-3.5 text-zinc-400" />
              Recent Rooms
            </div>
            <div className="space-y-1.5">
              {recentRooms.map((r) => (
                <div
                  key={r.roomId}
                  className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-zinc-200 truncate">{r.roomName}</div>
                    <div className="text-[10.5px] font-mono text-zinc-500 truncate">
                      {r.roomId}:{r.inviteCode} · {r.relayUrl}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleQuickRejoin(r)}
                      className="rounded-md bg-zinc-800 hover:bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-zinc-100 transition cursor-pointer"
                    >
                      Rejoin
                    </button>
                    <button
                      type="button"
                      onClick={() => send({ type: "local.recent_room.delete", roomId: r.roomId })}
                      title="Remove from recent rooms"
                      className="rounded-md p-1 text-zinc-500 hover:text-rose-400 hover:bg-zinc-900 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
