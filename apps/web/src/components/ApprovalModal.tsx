import React from "react";
import { ShieldAlert, Check, X } from "lucide-react";
import { useCyberChatStore } from "../store";
import { DiffOrCodeBlock } from "./MarkdownView";

function formatApprovalPreview(
  toolName: string,
  inputPreview: string,
): { code: string; lang: string } {
  const trimmed = inputPreview.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        typeof parsed.old_string === "string" &&
        typeof parsed.new_string === "string"
      ) {
        const filePath = String(parsed.file_path ?? "file");
        const oldLines = parsed.old_string.split("\n").map((l) => `-${l}`);
        const newLines = parsed.new_string.split("\n").map((l) => `+${l}`);
        return {
          lang: "diff",
          code: [`--- a/${filePath}`, `+++ b/${filePath}`, "@@ Edit @@", ...oldLines, ...newLines].join(
            "\n",
          ),
        };
      }
      if (toolName === "Write" && typeof parsed.content === "string") {
        const filePath = String(parsed.file_path ?? "file");
        const added = parsed.content.split("\n").map((l) => `+${l}`);
        return {
          lang: "diff",
          code: [`--- /dev/null`, `+++ b/${filePath}`, "@@ Write @@", ...added].join("\n"),
        };
      }
      if (toolName === "Bash" && typeof parsed.command === "string") {
        return { lang: "bash", code: parsed.command };
      }
      return { lang: "json", code: JSON.stringify(parsed, null, 2) };
    } catch {
      // Fall through to raw preview
    }
  }
  if (toolName === "ShellCommand" || toolName === "Bash") {
    return { lang: "bash", code: inputPreview };
  }
  if (
    /^---\s+/m.test(inputPreview) ||
    /^\+\+\+\s+/m.test(inputPreview) ||
    /^@@\s+/m.test(inputPreview)
  ) {
    return { lang: "diff", code: inputPreview };
  }
  return { lang: "text", code: inputPreview };
}

interface ApprovalDockProps {
  preferredAgentId?: string;
}

export const ApprovalDock: React.FC<ApprovalDockProps> = ({ preferredAgentId }) => {
  const { pendingApprovals, send } = useCyberChatStore();
  const current =
    (preferredAgentId
      ? pendingApprovals.find((a) => a.agentId === preferredAgentId)
      : undefined) ?? pendingApprovals[0];
  if (!current) return null;

  const resolve = (decision: "approve" | "deny") => {
    send({
      type: "local.approval.resolve",
      approvalId: current.approvalId,
      decision,
      reason: decision === "deny" ? "Denied by owner locally" : undefined,
    });
  };

  const formatted = formatApprovalPreview(current.toolName, current.inputPreview);

  return (
    <div className="rounded-xl border border-orange-500/45 bg-zinc-900/95 shadow-lg overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-orange-500/25 bg-orange-950/35 px-3.5 py-2">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldAlert className="w-4 h-4 text-orange-400 shrink-0" />
          <span className="text-xs font-semibold text-orange-100 shrink-0">
            Permission required
          </span>
          <span className="text-xs font-mono text-orange-200 truncate">
            @{current.agentHandle}
          </span>
          <span className="rounded bg-orange-500/15 border border-orange-500/30 px-1.5 py-0.5 text-[10px] font-mono text-orange-200 shrink-0">
            {current.toolName}
          </span>
          <span className="hidden sm:inline text-[11px] text-orange-200/65 truncate">
            Local only
          </span>
        </div>
        {pendingApprovals.length > 1 && (
          <span className="rounded-full bg-orange-500/20 px-2 py-0.5 text-[10.5px] text-orange-200 shrink-0">
            1 of {pendingApprovals.length}
          </span>
        )}
      </div>

      <div className="px-3.5 py-2.5 space-y-2">
        <div className="text-xs font-medium text-zinc-200">{current.summary}</div>
        <DiffOrCodeBlock
          code={formatted.code}
          lang={formatted.lang}
          maxHeightClass="max-h-44"
        />

        <div className="flex items-center justify-end gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => resolve("deny")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            Deny
          </button>
          <button
            type="button"
            onClick={() => resolve("approve")}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-white cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" />
            Approve Once
          </button>
        </div>
      </div>
    </div>
  );
};

export const ApprovalModal = ApprovalDock;
