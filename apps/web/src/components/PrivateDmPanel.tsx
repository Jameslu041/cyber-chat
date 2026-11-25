import React, { useEffect, useRef, useState } from "react";
import {
  Lock,
  Send,
  Share2,
  AlertCircle,
  Sparkles,
  Square,
  Loader2,
  ChevronDown,
  ChevronRight,
  Wrench,
  CheckCircle2,
  XCircle,
  Paperclip,
  Upload,
} from "lucide-react";
import type { ChatAttachment, LocalMountedAgent, TurnActivityStep } from "@cyber-chat/protocol";
import { useCyberChatStore } from "../store";
import { MarkdownView } from "./MarkdownView";
import { GroupDraftModal } from "./GroupDraftModal";
import { ApprovalDock } from "./ApprovalModal";
import { AttachmentList, PendingAttachmentStrip } from "./AttachmentList";
import { shouldAutoCollapsePaste, uploadAttachment } from "../lib/attachments";

interface LocalToolStepsDrawerProps {
  steps: TurnActivityStep[];
  defaultExpanded?: boolean;
}

const LocalToolStepsDrawer: React.FC<LocalToolStepsDrawerProps> = ({
  steps,
  defaultExpanded = false,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);
  if (steps.length === 0) return null;

  return (
    <div className="border-t border-zinc-800/70 mt-2 pt-1.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between py-1 text-[11px] text-zinc-400 hover:text-zinc-200 cursor-pointer"
      >
        <span className="inline-flex items-center gap-1.5">
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
          <Wrench className="w-3 h-3 text-zinc-500" />
          Inspect {steps.length} local tool {steps.length === 1 ? "step" : "steps"}
        </span>
      </button>

      {expanded && (
        <div className="mt-1.5 rounded-lg border border-zinc-800/60 bg-zinc-950/60 px-3 py-2 space-y-1.5">
          {steps.map((step) => (
            <div
              key={step.stepId}
              className="flex items-start justify-between gap-3 text-[11px] font-mono"
            >
              <div className="flex items-start gap-2 min-w-0">
                {step.status === "running" ? (
                  <Loader2 className="w-3.5 h-3.5 text-indigo-400 animate-spin mt-0.5 shrink-0" />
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
  );
};

interface PrivateDmPanelProps {
  agent: LocalMountedAgent;
}

export const PrivateDmPanel: React.FC<PrivateDmPanelProps> = ({ agent }) => {
  const {
    dmMessagesByAgent,
    dmStreamingByAgent,
    pendingEscalations,
    send,
    pushToast,
  } = useCyberChatStore();

  const [input, setInput] = useState("");
  const [draftSourceText, setDraftSourceText] = useState<string | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const messages = dmMessagesByAgent[agent.agentId] ?? [];
  const streaming = dmStreamingByAgent[agent.agentId];
  const agentEscalations = pendingEscalations.filter((e) => e.agentId === agent.agentId);
  const activeEscalation = agentEscalations[0];
  const activeEscalationIds = new Set(agentEscalations.map((e) => e.escalationId));
  const visibleMessages = messages.filter(
    (m) => !(m.role === "escalation" && m.escalationId && activeEscalationIds.has(m.escalationId)),
  );
  const latestStreamingStep = streaming?.steps[streaming.steps.length - 1];

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [visibleMessages.length, streaming?.text, streaming?.steps.length, agentEscalations.length]);

  useEffect(() => {
    if (activeEscalation?.escalationId) {
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [activeEscalation?.escalationId]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(136, Math.max(40, el.scrollHeight))}px`;
  }, [input]);

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const availableSlots = Math.max(0, 6 - pendingAttachments.length - uploadingCount);
    if (availableSlots === 0) {
      pushToast("warning", "Up to 6 attachments per DM message.");
      return;
    }
    const batch = incoming.slice(0, availableSlots);
    setUploadingCount((c) => c + batch.length);
    try {
      const results = await Promise.allSettled(
        batch.map((f) => uploadAttachment(f, f.name || "attachment", "dm")),
      );
      const uploaded: ChatAttachment[] = [];
      for (const res of results) {
        if (res.status === "fulfilled") {
          uploaded.push(res.value);
        } else {
          pushToast(
            "error",
            res.reason instanceof Error ? res.reason.message : "Failed to attach DM file",
          );
        }
      }
      if (uploaded.length > 0) {
        setPendingAttachments((prev) => [...prev, ...uploaded].slice(0, 6));
      }
    } finally {
      setUploadingCount((c) => Math.max(0, c - batch.length));
    }
  };

  const handleEscalationReply = (escalationId: string, replyText: string) => {
    if (!replyText.trim()) return;
    send({
      type: "local.dm.escalation.reply",
      escalationId,
      agentId: agent.agentId,
      replyText: replyText.trim(),
    });
  };

  const submitDm = () => {
    if (uploadingCount > 0) return;
    if (activeEscalation) {
      if (!input.trim()) return;
      handleEscalationReply(activeEscalation.escalationId, input);
      setInput("");
      return;
    }
    if ((!input.trim() && pendingAttachments.length === 0) || streaming) return;
    send({
      type: "local.dm.send",
      agentId: agent.agentId,
      text: input.trim(),
      ...(pendingAttachments.length > 0 ? { attachments: pendingAttachments } : {}),
    });
    setInput("");
    setPendingAttachments([]);
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    submitDm();
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (activeEscalation) return;
    const items = Array.from(e.clipboardData.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          const ext = file.type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
          imageFiles.push(
            new File([file], file.name || `dm-screenshot-${Date.now()}.${ext}`, {
              type: file.type,
            }),
          );
        }
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void handleFilesSelected(imageFiles);
      return;
    }

    const pastedText = e.clipboardData.getData("text/plain");
    if (pastedText && shouldAutoCollapsePaste(pastedText)) {
      e.preventDefault();
      const snippetFile = new File(
        [pastedText],
        `dm-snippet-${pendingAttachments.length + 1}.txt`,
        { type: "text/plain" },
      );
      void handleFilesSelected([snippetFile]);
    }
  };

  const handleStopDm = () => {
    send({
      type: "local.dm.interrupt",
      agentId: agent.agentId,
    });
  };

  return (
    <div
      onDragOver={(e) => {
        if (!activeEscalation && e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setIsDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDragging(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (!activeEscalation && e.dataTransfer.files?.length) {
          void handleFilesSelected(e.dataTransfer.files);
        }
      }}
      className="relative flex-1 flex flex-col min-h-0"
    >
      {isDragging && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-amber-950/45 backdrop-blur-xs border-2 border-dashed border-amber-400 m-3 rounded-2xl">
          <div className="flex flex-col items-center gap-2 text-amber-100">
            <Upload className="w-7 h-7 text-amber-300" />
            <span className="text-sm font-semibold">Drop files into Private DM</span>
            <span className="text-[11px] text-amber-200/75">
              Stored strictly on your laptop; never uploaded to Relay
            </span>
          </div>
        </div>
      )}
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

      {/* Private DM Messages */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
        {visibleMessages.length === 0 && !streaming && !activeEscalation && (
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

        {visibleMessages.map((m) => (
          <div
            key={m.id}
            className={`flex flex-col ${m.role === "owner" ? "items-end" : "items-start"}`}
          >
            <div
              className={`max-w-2xl rounded-xl border px-4 py-3 space-y-2 ${
                m.role === "owner"
                  ? "border-blue-500/35 bg-blue-600/20"
                  : m.role === "escalation"
                    ? "border-amber-500/35 bg-amber-500/10"
                    : "border-zinc-800 bg-zinc-900/80"
              }`}
            >
              <div className="flex items-center justify-between gap-4 text-[10px] text-zinc-400">
                <div className="flex items-center gap-2">
                  <span className="font-mono uppercase">
                    {m.role === "owner"
                      ? "You (Private)"
                      : m.role === "escalation"
                        ? `@${agent.handle} · Private Question`
                        : `@${agent.handle}`}
                  </span>
                  {m.status === "interrupted" && (
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[9.5px] text-zinc-300">
                      Interrupted
                    </span>
                  )}
                  {m.status === "error" && (
                    <span className="rounded bg-rose-500/15 border border-rose-500/30 px-1.5 py-0.5 text-[9.5px] text-rose-300">
                      Error
                    </span>
                  )}
                </div>
                {m.role === "agent" && (
                  <button
                    type="button"
                    onClick={() => setDraftSourceText(m.text)}
                    className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200 cursor-pointer"
                  >
                    <Share2 className="w-3 h-3" />
                    Draft for Group
                  </button>
                )}
              </div>
              {m.text.trim() && <MarkdownView text={m.text} />}
              <AttachmentList attachments={m.attachments} />
              {m.role === "agent" && m.steps && m.steps.length > 0 && (
                <LocalToolStepsDrawer steps={m.steps} />
              )}
            </div>
          </div>
        ))}

        {streaming && (
          <div className="flex flex-col items-start">
            <div className="w-full max-w-2xl rounded-xl border border-indigo-500/30 bg-zinc-900/80 px-4 py-3 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-[10px] font-mono text-indigo-300">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  <span className="truncate">
                    @{agent.handle} · {latestStreamingStep?.summary ?? "thinking privately..."}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleStopDm}
                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 px-2 py-0.5 text-[10.5px] font-medium text-rose-300 transition cursor-pointer"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  Stop
                </button>
              </div>
              {streaming.text ? (
                <MarkdownView text={streaming.text} />
              ) : (
                <p className="text-xs italic text-zinc-500">Gathering local evidence privately...</p>
              )}
              {streaming.steps.length > 0 && <LocalToolStepsDrawer steps={streaming.steps} />}
            </div>
          </div>
        )}
        <div ref={scrollEndRef} />
      </div>

      {/* Bottom-Docked Prompts + Unified Private Composer */}
      <div className="border-t border-zinc-800 bg-zinc-950/95 px-5 py-3 space-y-2.5">
        <ApprovalDock preferredAgentId={agent.agentId} />

        {activeEscalation && (
          <div className="rounded-xl border border-amber-500/45 bg-zinc-900/95 p-3.5 space-y-2.5 shadow-lg">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <AlertCircle className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="text-[11px] font-semibold text-amber-300">
                    Needs your private decision · Group turn paused
                  </div>
                  <p className="text-[13.5px] font-medium text-zinc-100 leading-snug">
                    {activeEscalation.question}
                  </p>
                  {activeEscalation.contextSummary && (
                    <p className="text-xs text-zinc-400 leading-relaxed whitespace-pre-wrap">
                      {activeEscalation.contextSummary}
                    </p>
                  )}
                </div>
              </div>
              {agentEscalations.length > 1 && (
                <span className="rounded-full bg-amber-500/20 border border-amber-500/35 px-2 py-0.5 text-[10.5px] text-amber-200 shrink-0">
                  1 of {agentEscalations.length}
                </span>
              )}
            </div>

            {activeEscalation.options && activeEscalation.options.length > 0 && (
              <div className="space-y-1.5 pt-0.5">
                {activeEscalation.options.map((opt, idx) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => handleEscalationReply(activeEscalation.escalationId, opt)}
                    className="w-full flex items-center gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/8 hover:bg-amber-500/18 hover:border-amber-400/60 px-3 py-2 text-left text-xs text-amber-100 transition cursor-pointer"
                  >
                    <span className="flex h-5 w-5 items-center justify-center rounded bg-amber-500/20 text-[10.5px] font-mono font-semibold text-amber-200 shrink-0">
                      {idx + 1}
                    </span>
                    <span className="flex-1">{opt}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {!activeEscalation && (
          <PendingAttachmentStrip
            attachments={pendingAttachments}
            uploadingCount={uploadingCount}
            scope="dm"
            onRemove={(id) =>
              setPendingAttachments((prev) => prev.filter((a) => a.id !== id))
            }
          />
        )}

        <form onSubmit={handleSend} className="flex items-end gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleFilesSelected(e.target.files);
              }
              e.target.value = "";
            }}
          />

          {!activeEscalation && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Attach private image or file (local only)"
              className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-amber-500/50 hover:text-zinc-100 transition cursor-pointer shrink-0"
            >
              <Paperclip className="w-4 h-4" />
            </button>
          )}

          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submitDm();
              }
            }}
            placeholder={
              activeEscalation
                ? activeEscalation.options?.length
                  ? "Or type a custom answer and press Enter to resume..."
                  : "Type your private decision and press Enter to resume..."
                : `Message @${agent.handle} privately or paste screenshot (never leaves your laptop)...`
            }
            className={`flex-1 rounded-xl border bg-zinc-900 px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none resize-none leading-5 max-h-34 ${
              activeEscalation
                ? "border-amber-500/55 focus:border-amber-400"
                : "border-zinc-800 focus:border-amber-500/60"
            }`}
          />
          {activeEscalation ? (
            <button
              type="submit"
              disabled={!input.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 px-4 py-2.5 text-xs font-semibold text-zinc-950 transition cursor-pointer shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              Reply &amp; Resume
            </button>
          ) : streaming ? (
            <button
              type="button"
              onClick={handleStopDm}
              className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 px-4 py-2.5 text-xs font-semibold text-rose-200 transition cursor-pointer shrink-0"
            >
              <Square className="w-3 h-3 fill-current" />
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={
                uploadingCount > 0 || (!input.trim() && pendingAttachments.length === 0)
              }
              className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 px-4 py-2.5 text-xs font-semibold text-zinc-950 transition cursor-pointer shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              Whisper
            </button>
          )}
        </form>
      </div>

      <GroupDraftModal
        open={draftSourceText !== null}
        agentId={agent.agentId}
        agentHandle={agent.handle}
        initialText={draftSourceText ?? ""}
        onClose={() => setDraftSourceText(null)}
      />
    </div>
  );
};
