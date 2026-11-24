import React from "react";
import { ShieldAlert, Check, X } from "lucide-react";
import { useCyberChatStore } from "../store";

export const ApprovalModal: React.FC = () => {
  const { pendingApprovals, send } = useCyberChatStore();
  const current = pendingApprovals[0];
  if (!current) return null;

  const resolve = (decision: "approve" | "deny") => {
    send({
      type: "local.approval.resolve",
      approvalId: current.approvalId,
      decision,
      reason: decision === "deny" ? "Denied by owner locally" : undefined,
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4">
      <div className="w-full max-w-xl rounded-xl border border-orange-500/40 bg-zinc-900 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-orange-500/30 bg-orange-950/30 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <ShieldAlert className="w-5 h-5 text-orange-400" />
            <div>
              <h3 className="text-sm font-semibold text-orange-100">
                Owner-Only Local Approval Required
              </h3>
              <p className="text-[11px] text-orange-200/70">
                @{current.agentHandle} wants to run <strong>{current.toolName}</strong> on your
                machine (invisible to teammates).
              </p>
            </div>
          </div>
          {pendingApprovals.length > 1 && (
            <span className="rounded-full bg-orange-500/20 px-2 py-0.5 text-[11px] text-orange-200">
              1 of {pendingApprovals.length}
            </span>
          )}
        </div>

        <div className="p-5 space-y-3">
          <div className="text-xs font-medium text-zinc-200">{current.summary}</div>
          <pre className="max-h-72 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-[11.5px] leading-5 text-zinc-200">
            <code>{current.inputPreview}</code>
          </pre>

          <div className="flex items-center justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => resolve("deny")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 px-4 py-2 text-xs font-medium text-zinc-200 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              Deny
            </button>
            <button
              type="button"
              onClick={() => resolve("approve")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
              Approve Once
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
