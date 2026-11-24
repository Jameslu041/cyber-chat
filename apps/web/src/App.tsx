import React, { useEffect, useMemo, useRef, useState } from "react";
import { Send, ShieldCheck, AlertTriangle, Play, Lock } from "lucide-react";
import { useCyberChatStore } from "./store";
import { OnboardingView } from "./components/OnboardingView";
import { Sidebar } from "./components/Sidebar";
import { MountAgentModal } from "./components/MountAgentModal";
import { AgentTurnCard } from "./components/AgentTurnCard";
import { PrivateDmPanel } from "./components/PrivateDmPanel";
import { ApprovalModal } from "./components/ApprovalModal";
import { MarkdownView } from "./components/MarkdownView";

export const App: React.FC = () => {
  const {
    daemonConnected,
    daemonError,
    room,
    memberId,
    mountedAgents,
    pendingEscalations,
    activeChannel,
    toasts,
    connectDaemon,
    send,
    setActiveChannel,
    dismissToast,
  } = useCyberChatStore();

  const [mountModalOpen, setMountModalOpen] = useState(false);
  const [composerText, setComposerText] = useState("");
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    connectDaemon();
  }, [connectDaemon]);

  const timeline = useMemo(() => {
    if (!room) return [];
    const items: Array<
      | { kind: "message"; ts: number; id: string; data: (typeof room.messages)[number] }
      | { kind: "turn"; ts: number; id: string; data: (typeof room.turns)[number] }
    > = [
      ...room.messages.map((m) => ({
        kind: "message" as const,
        ts: m.createdAt,
        id: m.id,
        data: m,
      })),
      ...room.turns.map((t) => ({
        kind: "turn" as const,
        ts: t.startedAt,
        id: t.turnId,
        data: t,
      })),
    ];
    items.sort((a, b) => a.ts - b.ts);
    return items;
  }, [room]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [timeline.length]);

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    if (!composerText.trim()) return;
    send({ type: "local.chat.send", text: composerText.trim() });
    setComposerText("");
  };

  const insertMention = (handle: string) => {
    setComposerText((prev) => `${prev}${prev && !prev.endsWith(" ") ? " " : ""}@${handle} `);
  };

  if (!daemonConnected) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-950 p-6">
        <div className="max-w-md rounded-xl border border-zinc-800 bg-zinc-900/70 p-6 text-center space-y-2">
          <h1 className="text-base font-semibold text-zinc-100">Connecting to Local Daemon...</h1>
          <p className="text-xs text-zinc-400">
            {daemonError ?? "Establishing loopback session on 127.0.0.1"}
          </p>
        </div>
      </div>
    );
  }

  const activeDmAgent =
    activeChannel.kind === "dm"
      ? mountedAgents.find((a) => a.agentId === activeChannel.agentId)
      : undefined;

  return (
    <div className="h-screen flex flex-col bg-zinc-950 text-zinc-100 overflow-hidden">
      {!room ? (
        <OnboardingView onOpenMountModal={() => setMountModalOpen(true)} />
      ) : (
        <div className="flex-1 flex min-h-0">
          <Sidebar onOpenMountModal={() => setMountModalOpen(true)} />

          {activeDmAgent ? (
            <PrivateDmPanel agent={activeDmAgent} />
          ) : (
            <main className="flex-1 flex flex-col min-h-0">
              {/* Top Bar */}
              <header className="flex items-center justify-between border-b border-zinc-800 bg-zinc-950/80 px-5 py-3">
                <div className="flex items-center gap-3">
                  <span className="text-sm font-semibold text-zinc-100"># {room.config.name}</span>
                  {room.activeFloor && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-500/15 border border-indigo-500/30 px-2.5 py-0.5 text-[11px] text-indigo-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-indigo-400 animate-pulse" />
                      Floor: @{room.activeFloor.agentHandle}
                    </span>
                  )}
                </div>

                {pendingEscalations.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setActiveChannel({ kind: "dm", agentId: pendingEscalations[0]!.agentId })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 px-3 py-1 text-xs font-medium text-amber-200 cursor-pointer"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    {pendingEscalations.length} Private Agent Question
                  </button>
                )}
              </header>

              {/* Circuit Breaker Banner */}
              {room.circuitState === "open" && (
                <div className="flex items-center justify-between border-b border-amber-500/30 bg-amber-950/30 px-5 py-2.5 text-xs text-amber-200">
                  <span className="inline-flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-400" />
                    Loop guard paused automatic agent turns ({room.consecutiveAgentTurns}/
                    {room.config.maxAgentOnlyTurns}). Send a message or resume.
                  </span>
                  <button
                    type="button"
                    onClick={() => send({ type: "local.room.circuit.resume", grantExtraTurns: 3 })}
                    className="inline-flex items-center gap-1 rounded-md bg-amber-500 hover:bg-amber-400 px-3 py-1 text-xs font-semibold text-zinc-950 cursor-pointer"
                  >
                    <Play className="w-3 h-3" />
                    Continue (+3)
                  </button>
                </div>
              )}

              {/* Timeline */}
              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
                {timeline.length === 0 && (
                  <div className="max-w-lg mx-auto mt-12 rounded-xl border border-dashed border-zinc-800 p-6 text-center space-y-2">
                    <p className="text-sm font-medium text-zinc-200">Room is ready</p>
                    <p className="text-xs text-zinc-400">
                      Mount your local agent in the sidebar, share the invite code with a teammate,
                      and type <code className="text-indigo-300">@AgentHandle</code> to start a
                      live cross-repo investigation.
                    </p>
                  </div>
                )}

                {timeline.map((item) => {
                  if (item.kind === "turn") {
                    const ag = room.agents.find((a) => a.agentId === item.data.agentId);
                    return (
                      <AgentTurnCard
                        key={item.id}
                        turn={item.data}
                        agent={ag}
                        memberId={memberId}
                      />
                    );
                  }

                  const m = item.data;
                  const isMine = m.senderId === memberId;
                  return (
                    <div
                      key={item.id}
                      className={`flex flex-col ${isMine ? "items-end" : "items-start"}`}
                    >
                      <div
                        className={`max-w-2xl rounded-xl border px-4 py-2.5 space-y-1 ${
                          isMine
                            ? "border-indigo-500/30 bg-indigo-500/15"
                            : "border-zinc-800 bg-zinc-900/70"
                        }`}
                      >
                        <div className="flex items-center gap-2 text-[11px] text-zinc-400">
                          <span className="font-semibold text-zinc-200">{m.senderName}</span>
                          {m.sourceDmAgentHandle && (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                              published from DM · @{m.sourceDmAgentHandle}
                            </span>
                          )}
                          {m.redactedCount > 0 && (
                            <span className="inline-flex items-center gap-0.5 text-[10px] text-emerald-300">
                              <ShieldCheck className="w-3 h-3" />
                              {m.redactedCount} redacted
                            </span>
                          )}
                        </div>
                        <MarkdownView text={m.text} />
                      </div>
                    </div>
                  );
                })}
                <div ref={scrollEndRef} />
              </div>

              {/* Quick @Mention Chips + Composer */}
              <div className="border-t border-zinc-800 bg-zinc-950/90 px-5 py-3 space-y-2">
                {room.agents.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[10.5px] text-zinc-500">Mention:</span>
                    {room.agents.map((ag) => (
                      <button
                        key={ag.agentId}
                        type="button"
                        onClick={() => insertMention(ag.handle)}
                        className="rounded-md border border-zinc-800 bg-zinc-900 hover:border-indigo-500/50 px-2 py-0.5 text-[11px] font-mono text-indigo-300 transition cursor-pointer"
                      >
                        @{ag.handle}
                      </button>
                    ))}
                  </div>
                )}

                <form onSubmit={handleSendChat} className="flex items-center gap-2.5">
                  <input
                    value={composerText}
                    onChange={(e) => setComposerText(e.target.value)}
                    placeholder="Describe the bug or @mention an agent to investigate..."
                    className="flex-1 rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!composerText.trim()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 px-4 py-2.5 text-xs font-semibold text-white transition cursor-pointer"
                  >
                    <Send className="w-3.5 h-3.5" />
                    Send
                  </button>
                </form>
              </div>
            </main>
          )}
        </div>
      )}

      {/* Modals & Toasts */}
      <MountAgentModal open={mountModalOpen} onClose={() => setMountModalOpen(false)} />
      <ApprovalModal />

      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 space-y-2 max-w-sm">
          {toasts.map((t) => (
            <div
              key={t.id}
              onClick={() => dismissToast(t.id)}
              className={`rounded-lg border px-3.5 py-2.5 text-xs shadow-xl cursor-pointer ${
                t.level === "error"
                  ? "border-rose-500/40 bg-rose-950/90 text-rose-100"
                  : t.level === "warning"
                    ? "border-amber-500/40 bg-amber-950/90 text-amber-100"
                    : t.level === "success"
                      ? "border-emerald-500/40 bg-emerald-950/90 text-emerald-100"
                      : "border-zinc-700 bg-zinc-900/95 text-zinc-100"
              }`}
            >
              {t.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
