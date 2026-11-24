import React, { useState } from "react";
import { Lock, Send, Share2, AlertCircle, Sparkles } from "lucide-react";
import type { LocalMountedAgent } from "@cyber-chat/protocol";
import { useCyberChatStore } from "../store";
import { MarkdownView } from "./MarkdownView";

interface PrivateDmPanelProps {
  agent: LocalMountedAgent;
}

export const PrivateDmPanel: React.FC<PrivateDmPanelProps> = ({ agent }) => {
  const {
    dmMessagesByAgent,
    dmStreamingByAgent,
    pendingEscalations,
    room,
    send,
    setActiveChannel,
  } = useCyberChatStore();

  const [input, setInput] = useState("");
  const [customReplies, setCustomReplies] = useState<Record<string, string>>({});

  const messages = dmMessagesByAgent[agent.agentId] ?? [];
  const streaming = dmStreamingByAgent[agent.agentId];
  const agentEscalations = pendingEscalations.filter((e) => e.agentId === agent.agentId);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    send({
      type: "local.dm.send",
      agentId: agent.agentId,
      text: input.trim(),
    });
    setInput("");
  };

  const handleEscalationReply = (escalationId: string, replyText: string) => {
    if (!replyText.trim()) return;
    send({
      type: "local.dm.escalation.reply",
      escalationId,
      agentId: agent.agentId,
      replyText: replyText.trim(),
    });
    setCustomReplies((prev) => ({ ...prev, [escalationId]: "" }));
  };

  const handlePublishToRoom = (text: string) => {
    send({
      type: "local.dm.publish_to_room",
      agentId: agent.agentId,
      text,
    });
    setActiveChannel({ kind: "room" });
  };

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Private DM Header */}
      <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-950/80 px-5 py-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-500/15 border border-amber-500/30">
            <Lock className="w-4 h-4 text-amber-300" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-zinc-100">
                Private DM · @{agent.handle}
              </h2>
              <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-mono text-zinc-400">
                {agent.provider}
              </span>
            </div>
            <p className="text-[11px] text-zinc-400">
              Local-only channel (127.0.0.1 + SQLite). Shares session context with group room; never
              sent to Relay.
            </p>
          </div>
        </div>
      </div>

      {/* Pending Mid-Turn Escalation Cards */}
      {agentEscalations.length > 0 && (
        <div className="border-b border-amber-500/30 bg-amber-950/20 p-4 space-y-3">
          {agentEscalations.map((esc) => (
            <div
              key={esc.escalationId}
              className="rounded-xl border border-amber-500/40 bg-zinc-900/90 p-4 space-y-3"
            >
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
                <div className="space-y-1 flex-1">
                  <div className="text-xs font-semibold text-amber-200">
                    Paused mid-investigation — needs your private decision
                  </div>
                  <p className="text-sm text-zinc-100">{esc.question}</p>
                  {esc.contextSummary && (
                    <p className="text-xs font-mono text-zinc-400">{esc.contextSummary}</p>
                  )}
                </div>
              </div>

              {esc.options && esc.options.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {esc.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => handleEscalationReply(esc.escalationId, opt)}
                      className="rounded-lg border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 px-3 py-1.5 text-xs text-amber-100 transition cursor-pointer"
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex gap-2">
                <input
                  value={customReplies[esc.escalationId] ?? ""}
                  onChange={(e) =>
                    setCustomReplies((prev) => ({ ...prev, [esc.escalationId]: e.target.value }))
                  }
                  placeholder="Or type a custom private instruction to unblock group turn..."
                  className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 focus:border-amber-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() =>
                    handleEscalationReply(esc.escalationId, customReplies[esc.escalationId] ?? "")
                  }
                  className="rounded-lg bg-amber-500 hover:bg-amber-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 cursor-pointer"
                >
                  Reply &amp; Resume
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Private DM Messages */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
        {messages.length === 0 && !streaming && (
          <div className="rounded-xl border border-dashed border-zinc-800 p-6 text-center space-y-2 max-w-md mx-auto mt-8">
            <Sparkles className="w-5 h-5 text-amber-400 mx-auto" />
            <div className="text-sm font-medium text-zinc-200">
              Private Backchannel with @{agent.handle}
            </div>
            <p className="text-xs text-zinc-400 leading-relaxed">
              Consult your agent privately, verify sensitive clues, or implement fixes without
              cluttering the shared room. You can publish any vetted summary back to the group with
              one click.
            </p>
          </div>
        )}

        {messages.map((m) => (
          <div
            key={m.id}
            className={`flex flex-col ${m.role === "owner" ? "items-end" : "items-start"}`}
          >
            <div
              className={`max-w-2xl rounded-xl border px-4 py-3 space-y-2 ${
                m.role === "owner"
                  ? "border-indigo-500/30 bg-indigo-500/15"
                  : m.role === "escalation"
                    ? "border-amber-500/35 bg-amber-500/10"
                    : "border-zinc-800 bg-zinc-900/70"
              }`}
            >
              <div className="flex items-center justify-between gap-4 text-[10px] text-zinc-400">
                <span className="font-mono uppercase">
                  {m.role === "owner"
                    ? "You (Private)"
                    : m.role === "escalation"
                      ? `@${agent.handle} · Private Question`
                      : `@${agent.handle}`}
                </span>
                {m.role === "agent" && room && (
                  <button
                    type="button"
                    onClick={() => handlePublishToRoom(m.text)}
                    className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200 cursor-pointer"
                  >
                    <Share2 className="w-3 h-3" />
                    Publish to Group
                  </button>
                )}
              </div>
              <MarkdownView text={m.text} />
            </div>
          </div>
        ))}

        {streaming && (
          <div className="flex flex-col items-start">
            <div className="max-w-2xl rounded-xl border border-indigo-500/30 bg-zinc-900/80 px-4 py-3 space-y-2">
              <div className="text-[10px] font-mono text-indigo-300">
                @{agent.handle} · typing privately...
              </div>
              <MarkdownView text={streaming.text} />
            </div>
          </div>
        )}
      </div>

      {/* Private Composer */}
      <form
        onSubmit={handleSend}
        className="border-t border-zinc-800 bg-zinc-950/90 px-5 py-3 flex items-center gap-2.5"
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={`Message @${agent.handle} privately (never leaves your laptop)...`}
          className="flex-1 rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-amber-500/60 focus:outline-none"
        />
        <button
          type="submit"
          disabled={!input.trim()}
          className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 px-4 py-2.5 text-xs font-semibold text-zinc-950 transition cursor-pointer"
        >
          <Send className="w-3.5 h-3.5" />
          Whisper
        </button>
      </form>
    </div>
  );
};
