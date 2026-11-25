import React, { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Loader2,
  ShieldCheck,
  X,
} from "lucide-react";
import type { ChatAttachment } from "@cyber-chat/protocol";
import { formatBytes, getAttachmentUrl } from "../lib/attachments";
import { DiffOrCodeBlock } from "./MarkdownView";

interface AttachmentListProps {
  attachments?: ChatAttachment[];
}

export const AttachmentList: React.FC<AttachmentListProps> = ({ attachments }) => {
  const [lightbox, setLightbox] = useState<ChatAttachment | null>(null);
  const [expandedText, setExpandedText] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightbox(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);

  if (!attachments || attachments.length === 0) return null;

  const images = attachments.filter((a) => a.kind === "image");
  const others = attachments.filter((a) => a.kind !== "image");

  return (
    <div className="space-y-2 pt-1">
      {images.length > 0 && (
        <div className={`grid gap-2 ${images.length === 1 ? "grid-cols-1" : "grid-cols-2"}`}>
          {images.map((img) => {
            const url = getAttachmentUrl(img);
            return (
              <div
                key={img.id}
                className="group relative overflow-hidden rounded-lg border border-zinc-700/70 bg-zinc-950/70"
              >
                <img
                  src={url}
                  alt={img.name}
                  onClick={() => setLightbox(img)}
                  className="max-h-56 w-full object-contain cursor-zoom-in bg-zinc-950/80"
                />
                <div className="flex items-center justify-between gap-2 border-t border-zinc-800/80 px-2.5 py-1 text-[10.5px] text-zinc-400">
                  <span className="truncate font-mono">{img.name}</span>
                  <span className="shrink-0">{formatBytes(img.sizeBytes)}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {others.map((att) => {
        const url = getAttachmentUrl(att);
        const isOpen = Boolean(expandedText[att.id]);
        const canPreviewText = att.kind === "text" && typeof att.textPreview === "string";
        const ext = att.name.includes(".") ? att.name.split(".").pop()?.toLowerCase() ?? "text" : "text";
        return (
          <div
            key={att.id}
            className="rounded-lg border border-zinc-700/70 bg-zinc-950/65 overflow-hidden"
          >
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
              <button
                type="button"
                onClick={() => {
                  if (canPreviewText) {
                    setExpandedText((prev) => ({ ...prev, [att.id]: !prev[att.id] }));
                  }
                }}
                className={`flex items-center gap-2 min-w-0 text-left ${
                  canPreviewText ? "cursor-pointer hover:text-zinc-100" : "cursor-default"
                }`}
              >
                {canPreviewText &&
                  (isOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                  ))}
                {att.kind === "text" ? (
                  <FileCode2 className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                )}
                <span className="font-mono text-zinc-200 truncate">{att.name}</span>
                <span className="text-[10.5px] text-zinc-500 shrink-0">
                  {formatBytes(att.sizeBytes)}
                </span>
                {att.redactedCount > 0 && (
                  <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5 text-[10px] text-emerald-300 shrink-0">
                    <ShieldCheck className="w-3 h-3" />
                    {att.redactedCount} redacted
                  </span>
                )}
              </button>
              <a
                href={url}
                download={att.name}
                className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 shrink-0"
              >
                <Download className="w-3 h-3" />
                Download
              </a>
            </div>
            {isOpen && canPreviewText && (
              <div className="border-t border-zinc-800/80 p-2">
                <DiffOrCodeBlock code={att.textPreview ?? ""} lang={ext} maxHeightClass="max-h-56" />
              </div>
            )}
          </div>
        );
      })}

      {lightbox && (
        <div
          onClick={() => setLightbox(null)}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/85 backdrop-blur-xs p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-5xl max-h-full flex flex-col items-center gap-3"
          >
            <div className="w-full flex items-center justify-between gap-4 text-xs text-zinc-200">
              <span className="font-mono truncate">{lightbox.name}</span>
              <div className="flex items-center gap-2">
                <a
                  href={getAttachmentUrl(lightbox)}
                  download={lightbox.name}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download
                </a>
                <button
                  type="button"
                  onClick={() => setLightbox(null)}
                  className="rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 p-1.5 text-zinc-200 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <img
              src={getAttachmentUrl(lightbox)}
              alt={lightbox.name}
              className="max-h-[82vh] max-w-full rounded-xl border border-zinc-800 object-contain shadow-2xl"
            />
          </div>
        </div>
      )}
    </div>
  );
};

interface PendingAttachmentStripProps {
  attachments: ChatAttachment[];
  uploadingCount: number;
  scope: "room" | "dm";
  onRemove: (attachmentId: string) => void;
}

export const PendingAttachmentStrip: React.FC<PendingAttachmentStripProps> = ({
  attachments,
  uploadingCount,
  scope,
  onRemove,
}) => {
  if (attachments.length === 0 && uploadingCount === 0) return null;

  const hasRoomImage = scope === "room" && attachments.some((a) => a.kind === "image");

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {attachments.map((att) => (
          <div
            key={att.id}
            className="flex items-center gap-2 rounded-lg border border-zinc-700/80 bg-zinc-900/90 px-2.5 py-1.5 text-xs"
          >
            {att.kind === "image" ? (
              <img
                src={getAttachmentUrl(att)}
                alt={att.name}
                className="h-7 w-7 rounded object-cover border border-zinc-700"
              />
            ) : att.kind === "text" ? (
              <FileCode2 className="w-4 h-4 text-sky-300 shrink-0" />
            ) : (
              <ImageIcon className="w-4 h-4 text-zinc-400 shrink-0" />
            )}
            <div className="max-w-44 min-w-0">
              <div className="truncate font-mono text-[11px] text-zinc-200">{att.name}</div>
              <div className="flex items-center gap-1.5 text-[10px] text-zinc-400">
                <span>{formatBytes(att.sizeBytes)}</span>
                {att.redactedCount > 0 && (
                  <span className="text-emerald-300">· {att.redactedCount} redacted</span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onRemove(att.id)}
              title="Remove attachment"
              className="rounded p-0.5 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}

        {uploadingCount > 0 && (
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/35 bg-indigo-950/30 px-2.5 py-1.5 text-[11px] text-indigo-200">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            Uploading {uploadingCount} file{uploadingCount > 1 ? "s" : ""}...
          </div>
        )}
      </div>

      {hasRoomImage && (
        <p className="text-[10.5px] text-amber-300/80">
          Note: image pixels are not auto-scrubbed for secrets — keep sensitive screenshots in Private DM.
        </p>
      )}
    </div>
  );
};
