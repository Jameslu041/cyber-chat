import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Send,
  ShieldCheck,
  AlertTriangle,
  Play,
  Lock,
  X,
  Paperclip,
  CornerUpLeft,
  Terminal,
  Upload,
  RefreshCw,
} from "lucide-react";
import type { ChatAttachment, MessageReplyRef } from "@cyber-chat/protocol";
import { useCyberChatStore } from "./store";
import { OnboardingView } from "./components/OnboardingView";
import { Sidebar } from "./components/Sidebar";
import { MountAgentModal } from "./components/MountAgentModal";
import { AgentTurnCard } from "./components/AgentTurnCard";
import { PrivateDmPanel } from "./components/PrivateDmPanel";
import { ApprovalDock } from "./components/ApprovalModal";
import { MarkdownView } from "./components/MarkdownView";
import { AttachmentList, PendingAttachmentStrip } from "./components/AttachmentList";
import { shouldAutoCollapsePaste, uploadAttachment } from "./lib/attachments";

interface SlashCommandItem {
  command: string;
  description: string;
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  { command: "/mention-only", description: "Switch room mode to @Mention Only" },
  { command: "/autonomous", description: "Switch room mode to Autonomous Triage" },
  { command: "/resume", description: "Resume circuit breaker (+3 agent turns)" },
  { command: "/dm", description: "Open Private DM with your mounted agent" },
  { command: "/mount", description: "Mount a local coding agent" },
  { command: "/attach", description: "Attach image, screenshot, log, or file" },
  { command: "/clear", description: "Clear draft text, attachments, and reply quote" },
];

export const App: React.FC = () => {
  const {
    daemonConnected,
    daemonError,
    relayUrl,
    relayStatus,
    relayLatencyMs,
    relayReconnectAttempt,
    relayError,
    room,
    memberId,
    mountedAgents,
    pendingEscalations,
    activeChannel,
    groupDraft,
    toasts,
    connectDaemon,
    send,
    setActiveChannel,
    setGroupDraft,
    pushToast,
    dismissToast,
  } = useCyberChatStore();

  const [mountModalOpen, setMountModalOpen] = useState(false);
  const [composerText, setComposerText] = useState("");
  const [caretPos, setCaretPos] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const [slashIdx, setSlashIdx] = useState(0);
  const [dismissedSlash, setDismissedSlash] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [replyTo, setReplyTo] = useState<MessageReplyRef | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const timelineContainerRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    connectDaemon();
  }, [connectDaemon]);

  useEffect(() => {
    if (groupDraft) {
      setComposerText(groupDraft.text);
      setCaretPos(groupDraft.text.length);
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    }
  }, [groupDraft]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(144, Math.max(40, el.scrollHeight))}px`;
  }, [composerText]);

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

  const latestTurn = room?.turns[room.turns.length - 1];
  const latestTurnStreamLen = latestTurn ? latestTurn.text.length + latestTurn.steps.length : 0;

  useEffect(() => {
    if (isNearBottomRef.current) {
      scrollEndRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [timeline.length, latestTurnStreamLen]);

  const handleTimelineScroll = () => {
    const el = timelineContainerRef.current;
    if (!el) return;
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const activeMention = useMemo(() => {
    const before = composerText.slice(0, caretPos);
    const match = before.match(/(?:^|[\s([{"'`])@([a-zA-Z0-9_-]*)$/);
    if (!match) return null;
    const query = match[1] ?? "";
    const startIdx = before.length - query.length - 1;
    return {
      query,
      startIdx,
      endIdx: caretPos,
      key: `${startIdx}:${query}`,
    };
  }, [composerText, caretPos]);

  const mentionMatches = useMemo(() => {
    if (!room || !activeMention || activeMention.key === dismissedMentionKey) return [];
    const q = activeMention.query.toLowerCase();
    return room.agents.filter(
      (ag) =>
        ag.handle.toLowerCase().includes(q) || ag.repoName.toLowerCase().includes(q),
    );
  }, [room, activeMention, dismissedMentionKey]);

  useEffect(() => {
    setMentionIdx(0);
  }, [activeMention?.key]);

  const activeSlash = useMemo(() => {
    if (dismissedSlash) return null;
    const match = composerText.match(/^\/([a-zA-Z0-9_-]*)$/);
    if (!match) return null;
    return (match[1] ?? "").toLowerCase();
  }, [composerText, dismissedSlash]);

  const slashMatches = useMemo(() => {
    if (activeSlash === null) return [];
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.command.slice(1).includes(activeSlash) ||
        cmd.description.toLowerCase().includes(activeSlash),
    );
  }, [activeSlash]);

  useEffect(() => {
    setSlashIdx(0);
  }, [activeSlash]);

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const availableSlots = Math.max(0, 6 - pendingAttachments.length - uploadingCount);
    if (availableSlots === 0) {
      pushToast("warning", "Up to 6 attachments per message.");
      return;
    }
    const batch = incoming.slice(0, availableSlots);
    if (incoming.length > availableSlots) {
      pushToast("warning", `Attached first ${availableSlots} file(s); max 6 per message.`);
    }

    setUploadingCount((c) => c + batch.length);
    try {
      const results = await Promise.allSettled(
        batch.map((f) => uploadAttachment(f, f.name || "attachment", "room")),
      );
      const uploaded: ChatAttachment[] = [];
      for (const res of results) {
        if (res.status === "fulfilled") {
          uploaded.push(res.value);
        } else {
          pushToast(
            "error",
            res.reason instanceof Error ? res.reason.message : "Failed to upload attachment",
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

  const executeSlashCommand = (cmdName: string) => {
    setComposerText("");
    setCaretPos(0);
    setDismissedSlash(false);
    switch (cmdName) {
      case "/mention-only":
        send({ type: "local.room.config.update", speakingMode: "mention_only" });
        pushToast("info", "Room mode set to @Mention Only");
        break;
      case "/autonomous":
        send({ type: "local.room.config.update", speakingMode: "autonomous" });
        pushToast("info", "Room mode set to Autonomous Triage");
        break;
      case "/resume":
        send({ type: "local.room.circuit.resume", grantExtraTurns: 3 });
        pushToast("success", "Resumed agent circuit (+3 turns)");
        break;
      case "/dm": {
        const target = mountedAgents[0];
        if (!target) {
          pushToast("warning", "Mount a local agent first to open Private DM");
        } else {
          setActiveChannel({ kind: "dm", agentId: target.agentId });
        }
        break;
      }
      case "/mount":
        setMountModalOpen(true);
        break;
      case "/attach":
        fileInputRef.current?.click();
        break;
      case "/clear":
        setPendingAttachments([]);
        setReplyTo(null);
        if (groupDraft) setGroupDraft(null);
        break;
    }
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const submitComposer = () => {
    if (uploadingCount > 0) return;
    if (slashMatches.length > 0 && /^\/[a-zA-Z0-9_-]+$/.test(composerText.trim())) {
      const exact = slashMatches.find((c) => c.command === composerText.trim().toLowerCase());
      if (exact) {
        executeSlashCommand(exact.command);
        return;
      }
    }
    if (!composerText.trim() && pendingAttachments.length === 0) return;
    if (relayStatus !== "connected") {
      pushToast("warning", "Relay is offline — waiting to reconnect before sending");
      return;
    }
    isNearBottomRef.current = true;
    send({
      type: "local.chat.send",
      text: composerText.trim(),
      ...(pendingAttachments.length > 0 ? { attachments: pendingAttachments } : {}),
      ...(replyTo ? { replyTo } : {}),
      sourceDmAgentHandle: groupDraft?.sourceDmAgentHandle,
    });
    setComposerText("");
    setCaretPos(0);
    setPendingAttachments([]);
    setReplyTo(null);
    if (groupDraft) {
      setGroupDraft(null);
    }
  };

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    submitComposer();
  };

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          const ext = file.type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
          const named = new File([file], file.name || `screenshot-${Date.now()}.${ext}`, {
            type: file.type,
          });
          imageFiles.push(named);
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
        `pasted-snippet-${pendingAttachments.length + 1}.txt`,
        { type: "text/plain" },
      );
      void handleFilesSelected([snippetFile]).then(() => {
        pushToast("info", "Long paste collapsed into a redacted text snippet attachment");
      });
    }
  };

  const selectMention = (handle: string) => {
    if (!activeMention) return;
    const before = composerText.slice(0, activeMention.startIdx);
    const after = composerText.slice(activeMention.endIdx);
    const inserted = `@${handle} `;
    const nextText = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    setComposerText(nextText);
    setCaretPos(nextCaret);
    setDismissedMentionKey(null);
    window.setTimeout(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    }, 0);
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (slashMatches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIdx((idx) => (idx + 1) % slashMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIdx((idx) => (idx - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = slashMatches[slashIdx] ?? slashMatches[0];
        if (chosen) executeSlashCommand(chosen.command);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedSlash(true);
        return;
      }
    }

    if (mentionMatches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIdx((idx) => (idx + 1) % mentionMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIdx((idx) => (idx - 1 + mentionMatches.length) % mentionMatches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = mentionMatches[mentionIdx] ?? mentionMatches[0];
        if (chosen) selectMention(chosen.handle);
        return;
      }
      if (e.key === "Escape" && activeMention) {
        e.preventDefault();
        setDismissedMentionKey(activeMention.key);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitComposer();
    }
  };

  const insertMention = (handle: string) => {
    setComposerText((prev) => {
      const next = `${prev}${prev && !/\s$/.test(prev) ? " " : ""}@${handle} `;
      setCaretPos(next.length);
      return next;
    });
    window.setTimeout(() => textareaRef.current?.focus(), 0);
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
            <main
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes("Files")) {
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
                if (e.dataTransfer.files?.length) {
                  void handleFilesSelected(e.dataTransfer.files);
                }
              }}
              className="relative flex-1 flex flex-col min-h-0"
            >
              {isDragging && (
                <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-indigo-950/50 backdrop-blur-xs border-2 border-dashed border-indigo-400 m-3 rounded-2xl">
                  <div className="flex flex-col items-center gap-2 text-indigo-100">
                    <Upload className="w-7 h-7 text-indigo-300" />
                    <span className="text-sm font-semibold">Drop images or files to attach to room</span>
                    <span className="text-[11px] text-indigo-200/75">
                      Text files are auto-redacted before leaving your machine
                    </span>
                  </div>
                </div>
              )}
              {/* Top Bar */}
              <header className="flex items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-950/80 px-5 py-3">
                <div className="flex items-center gap-3 min-w-0">
                  <span className="text-sm font-semibold text-zinc-100 truncate">
                    # {room.config.name}
                  </span>
                  {room.activeFloor && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-500/15 border border-indigo-500/30 px-2.5 py-0.5 text-[11px] text-indigo-300 shrink-0">
                      <span className="h-1.5 w-1.5 rounded-full bg-indigo-400 animate-pulse" />
                      Floor: @{room.activeFloor.agentHandle}
                    </span>
                  )}
                </div>

                <div
                  title={relayError ? `${relayUrl ?? ""} (${relayError})` : relayUrl ?? ""}
                  className="inline-flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900/90 px-2.5 py-1 text-[11px] shrink-0"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      relayStatus === "connected"
                        ? "bg-emerald-400"
                        : relayStatus === "connecting"
                          ? "bg-amber-400 animate-pulse"
                          : "bg-rose-400"
                    }`}
                  />
                  <span className="text-zinc-300">
                    {relayStatus === "connected"
                      ? "Connected"
                      : relayStatus === "connecting"
                        ? "Reconnecting..."
                        : "Offline"}
                  </span>
                  {relayStatus === "connected" && relayLatencyMs !== null && (
                    <span
                      className={`font-mono ${
                        relayLatencyMs < 150
                          ? "text-emerald-400"
                          : relayLatencyMs < 400
                            ? "text-amber-300"
                            : "text-rose-300"
                      }`}
                    >
                      {relayLatencyMs}ms
                    </span>
                  )}
                </div>
              </header>

              {/* Relay Reconnect Banner */}
              {relayStatus !== "connected" && (
                <div className="flex items-center justify-between gap-3 border-b border-rose-500/30 bg-rose-950/35 px-5 py-2 text-xs text-rose-200">
                  <span className="truncate">
                    Connection to Relay interrupted
                    {relayReconnectAttempt > 0 ? ` (retry #${relayReconnectAttempt})` : ""} — your
                    draft is safe and Private DM remains available.
                  </span>
                  <button
                    type="button"
                    onClick={() => send({ type: "local.relay.reconnect" })}
                    className="inline-flex items-center gap-1 rounded-md border border-rose-400/40 bg-rose-500/20 hover:bg-rose-500/30 px-2.5 py-1 text-[11px] font-semibold text-rose-100 transition cursor-pointer shrink-0"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Reconnect Now
                  </button>
                </div>
              )}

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
              <div
                ref={timelineContainerRef}
                onScroll={handleTimelineScroll}
                className="flex-1 overflow-y-auto px-5 py-4 space-y-4"
              >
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
                        onReply={(ref) => {
                          setReplyTo(ref);
                          window.setTimeout(() => textareaRef.current?.focus(), 0);
                        }}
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
                        className={`max-w-[min(78%,42rem)] rounded-xl border px-4 py-2.5 space-y-1.5 ${
                          isMine
                            ? "border-blue-500/35 bg-blue-600/20"
                            : "border-zinc-800 bg-zinc-900/80"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-3 text-[11px] text-zinc-400">
                          <div className="flex items-center gap-2">
                            <span
                              className={`font-semibold ${
                                isMine ? "text-blue-200" : "text-zinc-200"
                              }`}
                            >
                              {m.senderName}
                            </span>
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
                          <button
                            type="button"
                            onClick={() => {
                              setReplyTo({
                                targetKind: "message",
                                targetId: m.id,
                                authorName: m.senderName,
                                excerpt: (
                                  m.text.trim() ||
                                  m.attachments?.map((a) => a.name).join(", ") ||
                                  "attachment"
                                )
                                  .replace(/\s+/g, " ")
                                  .slice(0, 140),
                              });
                              window.setTimeout(() => textareaRef.current?.focus(), 0);
                            }}
                            title="Reply & quote"
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/70 transition cursor-pointer"
                          >
                            <CornerUpLeft className="w-3 h-3" />
                            Reply
                          </button>
                        </div>
                        {m.replyTo && (
                          <div className="rounded-lg border-l-2 border-indigo-400/70 bg-zinc-950/55 px-2.5 py-1.5 text-[11px] text-zinc-300">
                            <span className="font-semibold text-indigo-300 mr-1.5">
                              {m.replyTo.authorName}:
                            </span>
                            <span className="text-zinc-400">{m.replyTo.excerpt}</span>
                          </div>
                        )}
                        {m.text.trim() && <MarkdownView text={m.text} />}
                        <AttachmentList attachments={m.attachments} />
                      </div>
                    </div>
                  );
                })}
                <div ref={scrollEndRef} />
              </div>

              {/* Bottom-Docked Prompts + Quick @Mention Chips + Composer */}
              <div className="border-t border-zinc-800 bg-zinc-950/90 px-5 py-3 space-y-2.5">
                <ApprovalDock />

                {pendingEscalations.length > 0 && (() => {
                  const firstEsc = pendingEscalations[0]!;
                  return (
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-500/45 bg-amber-950/25 px-3.5 py-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <Lock className="w-4 h-4 text-amber-400 shrink-0" />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
                            <span>@{firstEsc.agentHandle} paused · needs your private decision</span>
                            {pendingEscalations.length > 1 && (
                              <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-100">
                                1 of {pendingEscalations.length}
                              </span>
                            )}
                          </div>
                          <p className="text-[11.5px] text-amber-100/80 truncate">
                            {firstEsc.question}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setActiveChannel({ kind: "dm", agentId: firstEsc.agentId })
                        }
                        className="rounded-lg bg-amber-500 hover:bg-amber-400 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition cursor-pointer shrink-0"
                      >
                        Answer Privately in DM &rarr;
                      </button>
                    </div>
                  );
                })()}

                {groupDraft && (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200">
                    <span className="inline-flex items-center gap-1.5">
                      <Lock className="w-3 h-3 text-amber-400" />
                      Draft from Private DM
                      {groupDraft.sourceDmAgentHandle
                        ? ` · @${groupDraft.sourceDmAgentHandle}`
                        : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => setGroupDraft(null)}
                      title="Dismiss draft source tag"
                      className="text-amber-300/70 hover:text-amber-100 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {replyTo && (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-indigo-500/35 bg-indigo-950/25 px-3 py-1.5 text-[11px] text-indigo-100">
                    <div className="flex items-center gap-2 min-w-0">
                      <CornerUpLeft className="w-3.5 h-3.5 text-indigo-300 shrink-0" />
                      <span className="font-semibold text-indigo-300 shrink-0">
                        Replying to {replyTo.authorName}:
                      </span>
                      <span className="truncate text-zinc-300">{replyTo.excerpt}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setReplyTo(null)}
                      title="Cancel reply"
                      className="text-indigo-300/70 hover:text-indigo-100 cursor-pointer shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                <PendingAttachmentStrip
                  attachments={pendingAttachments}
                  uploadingCount={uploadingCount}
                  scope="room"
                  onRemove={(id) =>
                    setPendingAttachments((prev) => prev.filter((a) => a.id !== id))
                  }
                />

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
                    <span className="text-[10.5px] text-zinc-600 ml-1">
                      · Type <code className="text-zinc-400">/</code> for commands · Paste screenshot
                    </span>
                  </div>
                )}

                <form onSubmit={handleSendChat} className="relative flex items-end gap-2">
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

                  {slashMatches.length > 0 && (
                    <div className="absolute bottom-full left-0 mb-2 w-96 max-w-full rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl overflow-hidden z-20">
                      <div className="flex items-center gap-1.5 border-b border-zinc-800 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                        <Terminal className="w-3 h-3" />
                        Slash Commands (↑↓ Enter / Tab)
                      </div>
                      <div className="max-h-52 overflow-y-auto py-1">
                        {slashMatches.map((cmd, idx) => (
                          <button
                            key={cmd.command}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              executeSlashCommand(cmd.command);
                            }}
                            className={`w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left text-xs cursor-pointer ${
                              idx === slashIdx
                                ? "bg-indigo-600/25 text-indigo-100"
                                : "text-zinc-200 hover:bg-zinc-800/70"
                            }`}
                          >
                            <span className="font-mono font-semibold text-indigo-300 shrink-0">
                              {cmd.command}
                            </span>
                            <span className="text-[11px] text-zinc-400 truncate">
                              {cmd.description}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {mentionMatches.length > 0 && (
                    <div className="absolute bottom-full left-0 mb-2 w-80 max-w-full rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl overflow-hidden z-20">
                      <div className="border-b border-zinc-800 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                        Mention Agent (↑↓ Enter / Tab)
                      </div>
                      <div className="max-h-48 overflow-y-auto py-1">
                        {mentionMatches.map((ag, idx) => (
                          <button
                            key={ag.agentId}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              selectMention(ag.handle);
                            }}
                            className={`w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs cursor-pointer ${
                              idx === mentionIdx
                                ? "bg-indigo-600/25 text-indigo-100"
                                : "text-zinc-200 hover:bg-zinc-800/70"
                            }`}
                          >
                            <span className="font-mono font-semibold text-indigo-300">
                              @{ag.handle}
                            </span>
                            <span className="text-[11px] text-zinc-400 truncate">
                              {ag.repoName}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    title="Attach image or file (or drag & drop / Cmd+V paste)"
                    className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-indigo-500/50 hover:text-zinc-100 transition cursor-pointer shrink-0"
                  >
                    <Paperclip className="w-4 h-4" />
                  </button>

                  <textarea
                    ref={textareaRef}
                    rows={1}
                    value={composerText}
                    onChange={(e) => {
                      setComposerText(e.target.value);
                      setCaretPos(e.target.selectionStart ?? e.target.value.length);
                      setDismissedMentionKey(null);
                      setDismissedSlash(false);
                    }}
                    onClick={(e) =>
                      setCaretPos(e.currentTarget.selectionStart ?? composerText.length)
                    }
                    onKeyUp={(e) =>
                      setCaretPos(e.currentTarget.selectionStart ?? composerText.length)
                    }
                    onKeyDown={handleComposerKeyDown}
                    onPaste={handleComposerPaste}
                    placeholder="Describe the bug, paste a screenshot, @mention an agent, or type /..."
                    className="flex-1 rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none resize-none leading-5 max-h-36"
                  />
                  <button
                    type="submit"
                    disabled={
                      relayStatus !== "connected" ||
                      uploadingCount > 0 ||
                      (!composerText.trim() && pendingAttachments.length === 0)
                    }
                    title={
                      relayStatus !== "connected"
                        ? "Waiting for Relay connection..."
                        : "Send message"
                    }
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 px-4 py-2.5 text-xs font-semibold text-white transition cursor-pointer shrink-0"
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

      {toasts.length > 0 && (
        <div className="fixed top-14 right-4 z-50 space-y-2 max-w-sm">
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
