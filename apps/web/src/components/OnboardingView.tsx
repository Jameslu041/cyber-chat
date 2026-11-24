import React, { useState } from "react";
import { Shield, Terminal, Users, ArrowRight, Sparkles, Plus } from "lucide-react";
import { useCyberChatStore } from "../store";

export const OnboardingView: React.FC<{ onOpenMountModal: () => void }> = ({
  onOpenMountModal,
}) => {
  const { defaultRelayUrl, displayName, detectedClis, mountedAgents, send } = useCyberChatStore();

  const [tab, setTab] = useState<"create" | "join">("create");
  const [relayUrl, setRelayUrl] = useState(defaultRelayUrl);
  const [name, setName] = useState(displayName || "Developer");
  const [roomName, setRoomName] = useState("Bug Triage Room");
  const [inviteInput, setInviteInput] = useState("");
  const [speakingMode, setSpeakingMode] = useState<"mention_only" | "autonomous">("mention_only");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (tab === "create") {
      send({
        type: "local.room.create",
        relayUrl: relayUrl.trim(),
        roomName: roomName.trim() || "Cyber-Chat Room",
        displayName: name.trim() || "Developer",
        speakingMode,
        maxAgentOnlyTurns: 5,
      });
      return;
    }

    // Parse "roomId:inviteCode" or "roomId inviteCode"
    const cleaned = inviteInput.trim();
    const sep = cleaned.includes(":") ? ":" : /\s+/;
    const [roomId, inviteCode] = cleaned.split(sep).map((s) => s.trim());
    if (!roomId || !inviteCode) return;

    send({
      type: "local.room.join",
      relayUrl: relayUrl.trim(),
      roomId,
      inviteCode,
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
                  className="inline-flex items-center gap-1.5 rounded-md bg-indigo-500/15 border border-indigo-500/30 px-2.5 py-1 text-xs text-indigo-200"
                >
                  <Sparkles className="w-3 h-3 text-indigo-400" />@{ag.handle}
                  <span className="text-[10px] text-indigo-300/70">({ag.provider})</span>
                </span>
              ))}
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
                onChange={(e) => setName(e.target.value)}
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
          ) : (
            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-zinc-400">
                Room Invite Token (<code className="text-zinc-300">roomId:INVITE-CODE</code>)
              </span>
              <input
                value={inviteInput}
                onChange={(e) => setInviteInput(e.target.value)}
                required
                placeholder="rm_a1b2c3d4e5f6:ABCD-EFGH"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100 focus:border-indigo-500 focus:outline-none"
              />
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
      </div>
    </div>
  );
};
