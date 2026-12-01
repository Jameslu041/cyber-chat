import React, { useState } from "react";
import {
  Copy,
  Check,
  Hash,
  Lock,
  Plus,
  Shield,
  Users,
  Bot,
  LogOut,
  Play,
  Trash2,
  Terminal,
} from "lucide-react";
import {
  encodeInviteLink,
  formatCliJoinCommand,
  type InterruptPolicy,
  type SafetyMode,
} from "@cyber-chat/protocol";
import { useCyberChatStore } from "../store";

interface SidebarProps {
  onOpenMountModal: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({ onOpenMountModal }) => {
  const {
    room,
    relayUrl,
    defaultRelayUrl,
    memberId,
    mountedAgents,
    pendingEscalations,
    activeChannel,
    setActiveChannel,
    send,
  } = useCyberChatStore();

  const [copiedMode, setCopiedMode] = useState<"link" | "cli" | null>(null);
  const [aclMenuAgentId, setAclMenuAgentId] = useState<string | null>(null);

  if (!room) return null;

  const effectiveRelay = relayUrl || defaultRelayUrl;
  const inviteLink = encodeInviteLink({
    relayUrl: effectiveRelay,
    roomId: room.config.roomId,
    inviteCode: room.config.inviteCode,
  });
  const cliCommand = formatCliJoinCommand({
    relayUrl: effectiveRelay,
    roomId: room.config.roomId,
    inviteCode: room.config.inviteCode,
  });

  const copyInvite = async (mode: "link" | "cli") => {
    await navigator.clipboard.writeText(mode === "cli" ? cliCommand : inviteLink);
    setCopiedMode(mode);
    setTimeout(() => setCopiedMode(null), 2000);
  };

  const toggleSpeakingMode = () => {
    const next = room.config.speakingMode === "mention_only" ? "autonomous" : "mention_only";
    send({ type: "local.room.config.update", speakingMode: next });
  };

  const setAclPolicy = (
    agentId: string,
    interruptPolicy: InterruptPolicy,
    interruptAllowlist?: string[],
  ) => {
    send({
      type: "local.agent.update_policy",
      agentId,
      interruptPolicy,
      interruptAllowlist,
    });
  };

  const toggleAllowlistMember = (
    agentId: string,
    currentAllowlist: string[],
    targetMemberId: string,
  ) => {
    const exists = currentAllowlist.includes(targetMemberId);
    const nextList = exists
      ? currentAllowlist.filter((id) => id !== targetMemberId)
      : [...currentAllowlist, targetMemberId];
    setAclPolicy(agentId, "allowlist", nextList);
  };

  const cycleSafety = (agentId: string, current: SafetyMode) => {
    const next: SafetyMode = current === "read_only" ? "approve_writes" : "read_only";
    send({ type: "local.agent.update_policy", agentId, safetyMode: next });
  };

  return (
    <aside className="w-72 shrink-0 border-r border-zinc-800 bg-zinc-950 flex flex-col min-h-0">
      {/* Room Header */}
      <div className="border-b border-zinc-800 p-4 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-sm font-semibold text-zinc-100 truncate">{room.config.name}</h1>
            <div className="mt-1 flex items-center gap-1">
              <button
                type="button"
                onClick={() => void copyInvite("link")}
                title={`Copy one-string invite link (${room.config.roomId}:${room.config.inviteCode})`}
                className="inline-flex items-center gap-1.5 rounded bg-zinc-900 border border-zinc-800 hover:border-indigo-500/50 px-2 py-0.5 text-[10.5px] font-mono text-zinc-300 hover:text-zinc-100 cursor-pointer"
              >
                {copiedMode === "link" ? (
                  <Check className="w-3 h-3 text-emerald-400" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                {copiedMode === "link" ? "Invite link copied!" : room.config.inviteCode}
              </button>
              <button
                type="button"
                onClick={() => void copyInvite("cli")}
                title="Copy npx cyber-chat --join command for remote teammates"
                className="inline-flex items-center gap-1 rounded bg-zinc-900 border border-zinc-800 hover:border-indigo-500/50 px-1.5 py-0.5 text-[10px] font-mono text-zinc-400 hover:text-indigo-200 cursor-pointer"
              >
                {copiedMode === "cli" ? (
                  <Check className="w-3 h-3 text-emerald-400" />
                ) : (
                  <Terminal className="w-3 h-3" />
                )}
                {copiedMode === "cli" ? "Copied" : "CLI"}
              </button>
            </div>
          </div>
          <button
            type="button"
            title="Leave room"
            onClick={() => send({ type: "local.room.leave" })}
            className="rounded-md p-1.5 text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>

        {/* Speaking Mode & Circuit Breaker Meter */}
        <div className="space-y-2 rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-2.5 text-[11px]">
          <div className="flex items-center justify-between">
            <span className="text-zinc-400">Speaking</span>
            <button
              type="button"
              onClick={toggleSpeakingMode}
              className="rounded bg-zinc-800 hover:bg-zinc-700 px-2 py-0.5 font-medium text-zinc-200 cursor-pointer"
            >
              {room.config.speakingMode === "mention_only" ? "@Mention Only" : "Autonomous"}
            </button>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-zinc-400">Agent Auto-Turns</span>
            <span
              className={`font-mono font-semibold ${
                room.circuitState === "open" ? "text-amber-400" : "text-emerald-400"
              }`}
            >
              {room.consecutiveAgentTurns}/{room.config.maxAgentOnlyTurns}
            </span>
          </div>
          {room.circuitState === "open" && (
            <button
              type="button"
              onClick={() => send({ type: "local.room.circuit.resume", grantExtraTurns: 3 })}
              className="w-full inline-flex items-center justify-center gap-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 py-1 text-[11px] font-medium text-amber-200 cursor-pointer"
            >
              <Play className="w-3 h-3" />
              Circuit Paused · Resume (+3)
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Navigation */}
      <div className="flex-1 overflow-y-auto p-3 space-y-5">
        {/* Channels */}
        <div className="space-y-1">
          <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Channels
          </div>
          <button
            type="button"
            onClick={() => setActiveChannel({ kind: "room" })}
            className={`w-full flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium transition cursor-pointer ${
              activeChannel.kind === "room"
                ? "bg-indigo-500/15 text-indigo-200 border border-indigo-500/30"
                : "text-zinc-300 hover:bg-zinc-900"
            }`}
          >
            <Hash className="w-3.5 h-3.5 text-indigo-400" />
            Group Triage Room
          </button>

          {mountedAgents.map((ag) => {
            const escCount = pendingEscalations.filter((e) => e.agentId === ag.agentId).length;
            const active = activeChannel.kind === "dm" && activeChannel.agentId === ag.agentId;
            return (
              <button
                key={`dm-${ag.agentId}`}
                type="button"
                onClick={() => setActiveChannel({ kind: "dm", agentId: ag.agentId })}
                className={`w-full flex items-center justify-between rounded-lg px-2.5 py-2 text-xs transition cursor-pointer ${
                  active
                    ? "bg-amber-500/15 text-amber-200 border border-amber-500/30"
                    : "text-zinc-300 hover:bg-zinc-900"
                }`}
              >
                <span className="inline-flex items-center gap-2 truncate">
                  <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span className="truncate">DM · @{ag.handle}</span>
                </span>
                {escCount > 0 && (
                  <span className="rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold text-zinc-950">
                    {escCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Online Agents */}
        <div className="space-y-2">
          <div className="flex items-center justify-between px-2">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 inline-flex items-center gap-1">
              <Bot className="w-3 h-3" />
              Online Agents ({room.agents.length})
            </span>
            <button
              type="button"
              onClick={onOpenMountModal}
              className="inline-flex items-center gap-1 text-[10.5px] font-medium text-indigo-400 hover:text-indigo-300 cursor-pointer"
            >
              <Plus className="w-3 h-3" />
              Mount
            </button>
          </div>

          <div className="space-y-2">
            {room.agents.map((ag) => {
              const isMine = ag.ownerMemberId === memberId;
              const owner = room.members.find((m) => m.memberId === ag.ownerMemberId);
              const localMeta = isMine
                ? mountedAgents.find((m) => m.agentId === ag.agentId)
                : undefined;
              const vendorLabel =
                ag.vendor ??
                (ag.provider === "codex"
                  ? "OpenAI"
                  : ag.provider === "claude"
                    ? "Anthropic"
                    : ag.provider === "mock"
                      ? "Built-in"
                      : ag.provider.toUpperCase());
              return (
                <div
                  key={ag.agentId}
                  className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`h-2 w-2 rounded-full shrink-0 ${
                          ag.status === "idle"
                            ? "bg-emerald-400"
                            : ag.status === "waiting_input" || ag.status === "waiting_approval"
                              ? "bg-amber-400 animate-pulse"
                              : "bg-indigo-400 animate-pulse"
                        }`}
                      />
                      <span className="text-xs font-mono font-semibold text-zinc-100 truncate">
                        @{ag.handle}
                      </span>
                    </div>
                    {isMine && (
                      <button
                        type="button"
                        title="Unmount local agent"
                        onClick={() => send({ type: "local.agent.unmount", agentId: ag.agentId })}
                        className="text-zinc-600 hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1 text-[10px] font-mono">
                    <span className="rounded bg-zinc-800/90 border border-zinc-700/60 px-1.5 py-0.5 text-zinc-300">
                      {vendorLabel} · {ag.model ?? ag.provider}
                    </span>
                    {ag.reasoningEffort && (
                      <span
                        title="Reasoning effort"
                        className="rounded bg-amber-500/10 border border-amber-500/25 px-1.5 py-0.5 text-amber-300"
                      >
                        ⚡ {ag.reasoningEffort}
                      </span>
                    )}
                  </div>

                  <div className="text-[10.5px] text-zinc-500 flex items-center justify-between">
                    <span className="truncate">{ag.repoName}</span>
                    <span>by {isMine ? "You" : owner?.displayName ?? "Peer"}</span>
                  </div>

                  {localMeta?.workspacePath && (
                    <div
                      title={localMeta.workspacePath}
                      className="truncate rounded bg-zinc-950/70 border border-zinc-800/70 px-1.5 py-0.5 text-[10px] font-mono text-zinc-500"
                    >
                      📁 {localMeta.workspacePath}
                    </div>
                  )}

                  {isMine ? (
                    <div className="space-y-1.5 pt-0.5">
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setAclMenuAgentId((prev) =>
                              prev === ag.agentId ? null : ag.agentId,
                            )
                          }
                          title="Configure who can interrupt/steer this agent"
                          className={`rounded border px-1.5 py-0.5 text-[10px] cursor-pointer ${
                            ag.interruptPolicy === "allowlist"
                              ? "border-indigo-500/40 bg-indigo-500/15 text-indigo-200"
                              : "border-zinc-700 bg-zinc-950 hover:border-indigo-500/60 text-zinc-300"
                          }`}
                        >
                          {ag.interruptPolicy === "owner_only"
                            ? "🔒 Only Me"
                            : ag.interruptPolicy === "allowlist"
                              ? `👥 Allowlist (${ag.interruptAllowlist.length})`
                              : "🌐 Room Steer"}
                        </button>
                        <button
                          type="button"
                          onClick={() => cycleSafety(ag.agentId, ag.safetyMode)}
                          title="Click to toggle Read-Only vs Owner-Approved Writes"
                          className={`rounded border px-1.5 py-0.5 text-[10px] cursor-pointer ${
                            ag.safetyMode === "read_only"
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : "border-orange-500/40 bg-orange-500/10 text-orange-300"
                          }`}
                        >
                          {ag.safetyMode === "read_only" ? "📖 Read-Only" : "✏️ Approve Writes"}
                        </button>
                      </div>

                      {aclMenuAgentId === ag.agentId && (
                        <div className="rounded-md border border-zinc-800 bg-zinc-950 p-2 space-y-2 text-[10.5px]">
                          <div className="grid grid-cols-3 gap-1">
                            {(
                              [
                                { id: "owner_only", label: "Only Me" },
                                { id: "allowlist", label: "Allowlist" },
                                { id: "room", label: "Room" },
                              ] as const
                            ).map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => setAclPolicy(ag.agentId, opt.id)}
                                className={`rounded px-1.5 py-1 text-center font-medium cursor-pointer ${
                                  ag.interruptPolicy === opt.id
                                    ? "bg-indigo-600 text-white"
                                    : "bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>

                          {ag.interruptPolicy === "allowlist" && (
                            <div className="space-y-1 border-t border-zinc-800/80 pt-1.5">
                              {room.members.filter((m) => m.memberId !== memberId).length === 0 ? (
                                <p className="text-[10px] text-zinc-500">
                                  No other teammates in room yet.
                                </p>
                              ) : (
                                room.members
                                  .filter((m) => m.memberId !== memberId)
                                  .map((m) => {
                                    const checked = ag.interruptAllowlist.includes(m.memberId);
                                    return (
                                      <label
                                        key={m.memberId}
                                        className="flex items-center gap-2 rounded px-1 py-0.5 hover:bg-zinc-900 cursor-pointer text-zinc-300"
                                      >
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={() =>
                                            toggleAllowlistMember(
                                              ag.agentId,
                                              ag.interruptAllowlist,
                                              m.memberId,
                                            )
                                          }
                                          className="rounded border-zinc-700 bg-zinc-900 accent-indigo-500"
                                        />
                                        <span className="truncate">{m.displayName}</span>
                                      </label>
                                    );
                                  })
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div
                      className={`flex items-center gap-1.5 text-[10px] ${
                        ag.interruptPolicy === "room" ||
                        (ag.interruptPolicy === "allowlist" &&
                          ag.interruptAllowlist.includes(memberId))
                          ? "text-emerald-400"
                          : "text-zinc-500"
                      }`}
                    >
                      <Shield className="w-3 h-3" />
                      {ag.interruptPolicy === "room"
                        ? "Room can stop/steer"
                        : ag.interruptPolicy === "allowlist"
                          ? ag.interruptAllowlist.includes(memberId)
                            ? "Allowlisted · you can stop/steer"
                            : "Allowlist-restricted"
                          : "Owner-locked"}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Online Humans */}
        <div className="space-y-1.5">
          <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500 inline-flex items-center gap-1">
            <Users className="w-3 h-3" />
            Teammates ({room.members.length})
          </div>
          {room.members.map((m) => (
            <div
              key={m.memberId}
              className="flex items-center justify-between px-2.5 py-1 text-xs text-zinc-300"
            >
              <span className="inline-flex items-center gap-2 truncate">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                {m.displayName}
                {m.memberId === memberId && (
                  <span className="text-[10px] text-zinc-500">(you)</span>
                )}
              </span>
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
};
