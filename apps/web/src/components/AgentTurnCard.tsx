import React, { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  CornerUpLeft,
  Loader2,
  ShieldCheck,
  Square,
  Wrench,
  CheckCircle2,
  XCircle,
  MessageSquareLock,
} from "lucide-react";
import type { AgentCard, AgentTurnRecord, MessageReplyRef } from "@cyber-chat/protocol";
import { useCyberChatStore } from "../store";
import { MarkdownView } from "./MarkdownView";

interface AgentTurnCardProps {
  turn: AgentTurnRecord;
  agent?: AgentCard;
  memberId: string;
  onReply?: (ref: MessageReplyRef) => void;
}

export const AgentTurnCard: React.FC<AgentTurnCardProps> = ({
  turn,
  agent,
  memberId,
  onReply,
}) => {
  const { send } = useCyberChatStore();
  const [expanded, setExpanded] = useState(false);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState("");

  const isRunning = turn.status === "running";
  const isOwner = turn.ownerMemberId === memberId;
  const canControl =
    isOwner ||
    agent?.interruptPolicy === "room" ||
    (agent?.interruptPolicy === "allowlist" && agent.interruptAllowlist.includes(memberId));

  const latestStep = turn.steps[turn.steps.length - 1];
  const isWaitingInput = agent?.status === "waiting_input" && isRunning;
  const isWaitingApproval = agent?.status === "waiting_approval" && isRunning;

  const handleInterrupt = () => {
    send({
      type: "local.agent.interrupt",
      targetAgentId: turn.agentId,
      reason: "Interrupted from room UI",
    });
  };

  const handleSteerSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!steerText.trim()) return;
    send({
      type: "local.agent.steer",
      targetAgentId: turn.agentId,
      instruction: steerText.trim(),
    });
    setSteerText("");
    setSteerOpen(false);
  };

  return (
    <div className={`flex flex-col ${isOwner ? "items-end" : "items-start"}`}>
      <div
        className={`w-fit min-w-[min(100%,22rem)] max-w-[min(78%,44rem)] rounded-xl border transition overflow-hidden ${
          isOwner
            ? isRunning
              ? "border-blue-400/60 bg-blue-600/22 shadow-lg shadow-blue-950/35"
              : "border-blue-500/35 bg-blue-600/15"
            : isRunning
              ? "border-zinc-600/80 bg-zinc-900/95 shadow-lg shadow-black/30"
              : "border-zinc-800 bg-zinc-900/80"
        }`}
      >
        {/* Card Header */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5 ${
            isOwner ? "border-blue-500/25" : "border-zinc-800/80"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                isWaitingInput
                  ? "bg-amber-400 animate-pulse"
                  : isWaitingApproval
                    ? "bg-orange-400 animate-pulse"
                    : isRunning
                      ? isOwner
                        ? "bg-blue-400 animate-pulse"
                        : "bg-zinc-300 animate-pulse"
                      : turn.status === "interrupted"
                        ? "bg-zinc-500"
                        : turn.status === "error"
                          ? "bg-rose-400"
                          : "bg-emerald-400"
              }`}
            />
            <span
              className={`text-xs font-semibold font-mono ${
                isOwner ? "text-blue-200" : "text-zinc-100"
              }`}
            >
              @{turn.agentHandle}
            </span>
            <span
              className={`rounded border px-1.5 py-0.5 text-[10px] font-mono ${
                isOwner
                  ? "bg-blue-950/70 border-blue-500/25 text-blue-100/90"
                  : "bg-zinc-800/90 border-zinc-700/60 text-zinc-300"
              }`}
            >
              {turn.vendor ?? agent?.vendor ?? turn.provider} ·{" "}
              {turn.model ?? agent?.model ?? turn.provider}
            </span>
            {(turn.reasoningEffort ?? agent?.reasoningEffort) && (
              <span className="rounded bg-amber-500/10 border border-amber-500/25 px-1.5 py-0.5 text-[10px] font-mono text-amber-300">
                ⚡ {turn.reasoningEffort ?? agent?.reasoningEffort}
              </span>
            )}
            <span
              className={`text-[11px] truncate ${
                isOwner ? "text-blue-200/65" : "text-zinc-400"
              }`}
            >
              {turn.repoName}
            </span>
            {turn.controlNote && (
              <span className="rounded bg-amber-500/15 border border-amber-500/30 px-1.5 py-0.5 text-[10px] text-amber-300">
                {turn.controlNote}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {turn.redactedCount > 0 && (
              <span
                title="Secrets scrubbed locally before reaching Relay"
                className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 text-[10px] font-medium text-emerald-300"
              >
                <ShieldCheck className="w-3 h-3" />
                {turn.redactedCount} redacted
              </span>
            )}

            {onReply && !isRunning && turn.text.trim() && (
              <button
                type="button"
                onClick={() =>
                  onReply({
                    targetKind: "turn",
                    targetId: turn.turnId,
                    authorName: `@${turn.agentHandle}`,
                    excerpt: turn.text.trim().replace(/\s+/g, " ").slice(0, 140),
                  })
                }
                title="Reply & quote this agent response"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/70 transition cursor-pointer"
              >
                <CornerUpLeft className="w-3 h-3" />
                Reply
              </button>
            )}

            {isRunning && canControl && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleInterrupt}
                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 px-2 py-1 text-[11px] font-medium text-rose-300 transition cursor-pointer"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  Stop
                </button>
                <button
                  type="button"
                  onClick={() => setSteerOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 px-2 py-1 text-[11px] font-medium text-amber-200 transition cursor-pointer"
                >
                  <CornerDownRight className="w-3 h-3" />
                  Steer
                </button>
              </div>
            )}

            {isRunning && !canControl && (
              <span className="text-[10px] text-zinc-500">🔒 Owner-controlled</span>
            )}
          </div>
        </div>

        {/* Live Pulse Bar when Running */}
        {isRunning && (
          <div
            className={`flex items-center gap-2 px-4 py-1.5 text-[11px] border-b ${
              isOwner
                ? "bg-blue-950/45 border-blue-500/20 text-blue-100/80"
                : "bg-zinc-950/55 border-zinc-800/70 text-zinc-400"
            }`}
          >
            {isWaitingInput ? (
              <>
                <MessageSquareLock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span className="text-amber-300">
                  Waiting for owner&apos;s private DM confirmation...
                </span>
              </>
            ) : isWaitingApproval ? (
              <>
                <Loader2 className="w-3.5 h-3.5 text-orange-400 animate-spin shrink-0" />
                <span className="text-orange-300">
                  Waiting for owner&apos;s local write approval...
                </span>
              </>
            ) : (
              <>
                <Loader2
                  className={`w-3.5 h-3.5 animate-spin shrink-0 ${
                    isOwner ? "text-blue-300" : "text-zinc-300"
                  }`}
                />
                <span className="truncate font-mono">
                  {latestStep?.summary ?? agent?.statusDetail ?? "Investigating local repository..."}
                </span>
              </>
            )}
          </div>
        )}

        {/* Inline Steer Box */}
        {steerOpen && isRunning && (
          <form
            onSubmit={handleSteerSubmit}
            className="flex items-center gap-2 border-b border-zinc-800 bg-amber-950/20 px-4 py-2"
          >
            <input
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              placeholder={`Steer @${turn.agentHandle} (e.g. Skip Redis, inspect orderController.ts:80)`}
              autoFocus
              className="flex-1 rounded-md border border-amber-500/30 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:border-amber-400"
            />
            <button
              type="submit"
              className="rounded-md bg-amber-500 hover:bg-amber-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 cursor-pointer"
            >
              Redirect
            </button>
          </form>
        )}

        {/* Main Markdown Conclusion */}
        <div className="px-4 py-3 min-w-0">
          {turn.text ? (
            <MarkdownView text={turn.text} />
          ) : isRunning ? (
            <p className="text-xs italic text-zinc-500">Gathering evidence from local workspace...</p>
          ) : (
            <p className="text-xs italic text-zinc-500">
              {turn.status === "interrupted" ? "Turn interrupted." : "(no text output)"}
            </p>
          )}
        </div>

        {/* Collapsible Tool Trace Drawer */}
        {turn.steps.length > 0 && (
          <div className={`border-t ${isOwner ? "border-blue-500/25" : "border-zinc-800/75"}`}>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className={`w-full flex items-center justify-between px-4 py-2 text-[11px] text-zinc-400 hover:text-zinc-200 transition cursor-pointer ${
                isOwner ? "hover:bg-blue-500/10" : "hover:bg-zinc-800/35"
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                {expanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
                <Wrench className="w-3 h-3 text-zinc-500" />
                Inspect {turn.steps.length} tool {turn.steps.length === 1 ? "step" : "steps"}
              </span>
              {turn.durationMs !== undefined && (
                <span className="font-mono text-zinc-500">
                  {(turn.durationMs / 1000).toFixed(1)}s
                </span>
              )}
            </button>

            {expanded && (
              <div
                className={`border-t px-4 py-2.5 space-y-1.5 ${
                  isOwner
                    ? "border-blue-500/20 bg-blue-950/40"
                    : "border-zinc-800/60 bg-zinc-950/60"
                }`}
              >
                {turn.steps.map((step) => (
                  <div
                    key={step.stepId}
                    className="flex items-start justify-between gap-3 text-[11px] font-mono"
                  >
                    <div className="flex items-start gap-2 min-w-0">
                      {step.status === "running" ? (
                        <Loader2
                          className={`w-3.5 h-3.5 animate-spin mt-0.5 shrink-0 ${
                            isOwner ? "text-blue-400" : "text-zinc-300"
                          }`}
                        />
                      ) : step.status === "denied" || step.status === "error" ? (
                        <XCircle className="w-3.5 h-3.5 text-rose-400 mt-0.5 shrink-0" />
                      ) : (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 mt-0.5 shrink-0" />
                      )}
                      <span className="text-zinc-300 break-all">{step.summary}</span>
                    </div>
                    {step.durationMs !== undefined && (
                      <span className="text-zinc-500 shrink-0">{step.durationMs}ms</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
