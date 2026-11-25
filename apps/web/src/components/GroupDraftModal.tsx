import React, { useEffect, useRef, useState } from "react";
import {
  X,
  ShieldCheck,
  Sparkles,
  Send,
  CornerDownRight,
  Loader2,
  AlertCircle,
  AtSign,
} from "lucide-react";
import { useCyberChatStore, type RedactionPreviewResult } from "../store";
import { MarkdownView } from "./MarkdownView";

interface GroupDraftModalProps {
  open: boolean;
  agentId: string;
  agentHandle: string;
  initialText: string;
  onClose: () => void;
}

export const GroupDraftModal: React.FC<GroupDraftModalProps> = ({
  open,
  agentId,
  agentHandle,
  initialText,
  onClose,
}) => {
  const { room, redactionPreviews, dmSummaries, send, setGroupDraft, setActiveChannel } =
    useCyberChatStore();

  const [draftText, setDraftText] = useState(initialText);
  const [previewReqId, setPreviewReqId] = useState<string | null>(null);
  const [lastPreview, setLastPreview] = useState<RedactionPreviewResult | null>(null);
  const [summaryReqId, setSummaryReqId] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setDraftText(initialText);
      setSummaryReqId(null);
      setSummaryError(null);
      setLastPreview(null);
    }
    wasOpenRef.current = open;
  }, [open, initialText]);

  // Debounced live local redaction preview
  useEffect(() => {
    if (!open) return;
    const delayMs = lastPreview === null ? 0 : 150;
    const timer = window.setTimeout(() => {
      const reqId = `prv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setPreviewReqId(reqId);
      send({
        type: "local.redaction.preview",
        requestId: reqId,
        agentId,
        text: draftText,
      });
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [open, draftText, agentId, send]);

  const currentPreview = previewReqId ? redactionPreviews[previewReqId] : undefined;
  useEffect(() => {
    if (currentPreview) {
      setLastPreview(currentPreview);
    }
  }, [currentPreview]);

  const summaryResult = summaryReqId ? dmSummaries[summaryReqId] : undefined;
  useEffect(() => {
    if (!summaryResult) return;
    if (summaryResult.ok && summaryResult.summaryText) {
      setDraftText(summaryResult.summaryText);
      setSummaryError(null);
    } else if (!summaryResult.ok) {
      setSummaryError(summaryResult.error ?? "Failed to generate group summary.");
    }
    setSummaryReqId(null);
  }, [summaryResult]);

  if (!open) return null;

  const activePreview = currentPreview ?? lastPreview;
  const isSummarizing = Boolean(summaryReqId);

  const handleSummarize = () => {
    if (!draftText.trim() || isSummarizing) return;
    const reqId = `sum_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setSummaryError(null);
    setSummaryReqId(reqId);
    send({
      type: "local.dm.summarize_for_group",
      requestId: reqId,
      agentId,
      sourceText: draftText,
    });
  };

  const appendMention = (handle: string) => {
    setDraftText((prev) => `${prev}${prev && !/\s$/.test(prev) ? " " : ""}@${handle} `);
  };

  const handleMoveToComposer = () => {
    if (!draftText.trim() || !room) return;
    setGroupDraft({
      text: draftText.trim(),
      sourceDmAgentId: agentId,
      sourceDmAgentHandle: agentHandle,
    });
    onClose();
    setActiveChannel({ kind: "room" });
  };

  const handlePublishNow = () => {
    if (!draftText.trim() || !room) return;
    send({
      type: "local.dm.publish_to_room",
      agentId,
      text: draftText.trim(),
    });
    onClose();
    setActiveChannel({ kind: "room" });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4">
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border border-zinc-800 bg-zinc-900 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-zinc-100">
              Draft for Group Room · @{agentHandle}
            </h3>
            <p className="text-[11px] text-zinc-400">
              Edit, trim, or summarize privately before sharing. Outbound secrets are verified locally.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {/* Toolbar: Mentions + Summarize */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {room && room.agents.length > 0 && (
                <>
                  <span className="inline-flex items-center gap-1 text-[10.5px] text-zinc-500">
                    <AtSign className="w-3 h-3" />
                    Mention:
                  </span>
                  {room.agents.map((ag) => (
                    <button
                      key={ag.agentId}
                      type="button"
                      onClick={() => appendMention(ag.handle)}
                      className="rounded-md border border-zinc-800 bg-zinc-950 hover:border-indigo-500/50 px-2 py-0.5 text-[11px] font-mono text-indigo-300 transition cursor-pointer"
                    >
                      @{ag.handle}
                    </button>
                  ))}
                </>
              )}
            </div>

            <button
              type="button"
              onClick={handleSummarize}
              disabled={!draftText.trim() || isSummarizing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-amber-200 transition cursor-pointer"
            >
              {isSummarizing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              {isSummarizing ? "Summarizing..." : "Summarize for Group"}
            </button>
          </div>

          {summaryError && (
            <div className="flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{summaryError}</span>
            </div>
          )}

          {/* Editable Draft Textarea */}
          <textarea
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            rows={7}
            placeholder="Trim private context and keep only actionable findings for the group room..."
            className="w-full rounded-xl border border-zinc-800 bg-zinc-950 p-3.5 text-xs leading-relaxed font-mono text-zinc-100 placeholder:text-zinc-600 focus:border-indigo-500 focus:outline-none resize-y"
          />

          {/* Live Outbound Redaction Preview */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-3.5 py-2">
              <div className="flex items-center gap-2">
                <ShieldCheck
                  className={`w-4 h-4 ${
                    activePreview && activePreview.redactedCount > 0
                      ? "text-amber-400"
                      : "text-emerald-400"
                  }`}
                />
                <span className="text-[11px] font-medium text-zinc-200">
                  Live Outbound Redaction Preview
                </span>
              </div>

              {activePreview && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium border ${
                      activePreview.redactedCount === 0
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                        : "border-amber-500/40 bg-amber-500/15 text-amber-200"
                    }`}
                  >
                    {activePreview.redactedCount === 0
                      ? "Clean · 0 secrets detected"
                      : `${activePreview.redactedCount} secret(s) will be scrubbed`}
                  </span>
                  {activePreview.categories.map((cat) => (
                    <span
                      key={cat}
                      className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-mono text-zinc-300"
                    >
                      {cat}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {activePreview && activePreview.mentions.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-800/60 bg-indigo-950/20 px-3.5 py-1.5 text-[10.5px]">
                <span className="text-zinc-400">Will wake:</span>
                {activePreview.mentions.map((m) => (
                  <span
                    key={m}
                    className="rounded bg-indigo-500/20 border border-indigo-500/30 px-1.5 py-0.5 font-mono text-indigo-300"
                  >
                    @{m}
                  </span>
                ))}
              </div>
            )}

            <div className="max-h-52 overflow-y-auto p-3.5">
              {activePreview ? (
                activePreview.redactedText ? (
                  <MarkdownView text={activePreview.redactedText} />
                ) : (
                  <p className="text-xs italic text-zinc-500">(empty draft)</p>
                )
              ) : (
                <p className="text-xs italic text-zinc-500">Scanning for secrets...</p>
              )}
            </div>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 bg-zinc-950/60 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-zinc-700 hover:bg-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-300 cursor-pointer"
          >
            Cancel
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleMoveToComposer}
              disabled={!draftText.trim() || !room}
              title={!room ? "Join a room first" : "Load draft into group chat composer"}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/15 hover:bg-indigo-500/25 disabled:opacity-40 px-3.5 py-2 text-xs font-medium text-indigo-200 cursor-pointer"
            >
              <CornerDownRight className="w-3.5 h-3.5" />
              Move to Room Composer
            </button>
            <button
              type="button"
              onClick={handlePublishNow}
              disabled={!draftText.trim() || !room}
              title={!room ? "Join a room first" : `Publish directly to #${room.config.name}`}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              Publish to #{room?.config.name ?? "Room"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
