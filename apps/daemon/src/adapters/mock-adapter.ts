import crypto from "node:crypto";
import type {
  AdapterCallbacks,
  AdapterSessionConfig,
  AdapterTurnInput,
  AdapterTurnResult,
  AgentAdapter,
} from "./types.js";

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("ABORTED"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("ABORTED"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Deterministic mock coding agent for fast local demos and automated E2E tests.
 * Supports special prompt cues:
 * - `[SIM_SLOW]` -> longer step delay so remote Interrupt / Steer can be tested reliably
 * - `[SIM_SECRET]` -> includes a fake OpenAI key to prove outbound SecretRedactor catches it
 * - `[SIM_WRITE]` -> requests a mutating Edit tool call to test Read-Only vs Owner-Only Approval
 * - `[SIM_ASK_OWNER]` -> invokes private owner escalation (`ask_owner_privately`) mid-turn
 * - `[SIM_HANDOFF:@Handle]` -> mentions `@Handle` in final response to test agent-to-agent chaining
 */
function extractLatestCueSegment(prompt: string, isPrivateDm?: boolean): string {
  if (isPrivateDm) {
    const idx = prompt.lastIndexOf("Owner's private message:");
    return idx >= 0 ? prompt.slice(idx) : prompt;
  }
  // Only inspect the most recent message or steer instruction so historical cues don't replay
  const markerRe = /\[(?:Human|Agent|System|MID-TURN STEER)[^\]]*\]:/g;
  let lastIdx = -1;
  let match: RegExpExecArray | null;
  while ((match = markerRe.exec(prompt)) !== null) {
    lastIdx = match.index;
  }
  return lastIdx >= 0 ? prompt.slice(lastIdx) : prompt;
}

export class MockAgentAdapter implements AgentAdapter {
  readonly provider = "mock" as const;
  private config: AdapterSessionConfig | null = null;
  private activeAbort: AbortController | null = null;
  private activeTurnId: string | null = null;
  private steered = false;

  async startSession(config: AdapterSessionConfig): Promise<void> {
    this.config = config;
  }

  async sendTurn(input: AdapterTurnInput, callbacks: AdapterCallbacks): Promise<AdapterTurnResult> {
    const controller = new AbortController();
    this.activeAbort = controller;
    this.activeTurnId = input.turnId;
    this.steered = false;
    const cueSource = extractLatestCueSegment(input.prompt, input.isPrivateDm);
    const stepDelay = cueSource.includes("[SIM_SLOW]") ? 600 : 35;
    const handle = this.config?.handle ?? "MockAgent";

    try {
      if (input.prompt.includes("[LOCAL DRAFT HELPER")) {
        const marker = "Private note to summarize:\n";
        const idx = input.prompt.indexOf(marker);
        const rawSource = (idx >= 0 ? input.prompt.slice(idx + marker.length) : input.prompt).trim();
        const firstLine = rawSource.split(/\r?\n/).find((l) => l.trim()) ?? rawSource;
        const secretMatch = rawSource.match(/\bsk-proj-[A-Za-z0-9_-]+\b/)?.[0];
        const summaryLines = [
          `**Group Summary from @${handle}**:`,
          `- ${firstLine.slice(0, 220)}`,
        ];
        if (secretMatch && !firstLine.includes(secretMatch)) {
          summaryLines.push(`- Note token: ${secretMatch}`);
        }
        const summary = summaryLines.join("\n");
        callbacks.onStatus?.("streaming", "Drafting group summary...");
        callbacks.onTextDelta(summary);
        return { finalText: summary, status: "completed" };
      }

      callbacks.onStatus?.("thinking", "Scanning local repository...");
      const step1Id = `step_${crypto.randomUUID().slice(0, 8)}`;
      const t0 = Date.now();
      callbacks.onActivity({
        stepId: step1Id,
        toolName: "Grep",
        summary: `Grep error handlers in ${this.config?.workspacePath ?? "."}`,
        status: "running",
        startedAt: t0,
      });
      await delay(stepDelay, controller.signal);
      callbacks.onActivity({
        stepId: step1Id,
        toolName: "Grep",
        summary: `Grep error handlers in ${this.config?.workspacePath ?? "."}`,
        status: "done",
        startedAt: t0,
        durationMs: Date.now() - t0,
      });

      let ownerGuidance = "";
      if (cueSource.includes("[SIM_ASK_OWNER]") && callbacks.requestOwnerEscalation) {
        callbacks.onStatus?.("waiting_input", "Waiting for owner private confirmation...");
        ownerGuidance = await callbacks.requestOwnerEscalation({
          question: "Found internal flag LEGACY_VAT_BYPASS=true. Should I disclose it or report only the schema mismatch?",
          options: [
            "Report only the schema mismatch (keep internal flag private)",
            "Mention both the flag and the schema mismatch",
          ],
          contextSummary: "src/billing/vat.ts:42 — staging flag bypasses EU VAT validation",
        });
        callbacks.onStatus?.("thinking", "Resuming with owner guidance...");
      }

      if (cueSource.includes("[SIM_WRITE]")) {
        const writeStepId = `step_${crypto.randomUUID().slice(0, 8)}`;
        const w0 = Date.now();
        callbacks.onActivity({
          stepId: writeStepId,
          toolName: "Edit",
          summary: "Edit src/orderController.ts (guard null customer.vatId)",
          status: "running",
          startedAt: w0,
        });

        if (input.safetyMode === "read_only") {
          callbacks.onActivity({
            stepId: writeStepId,
            toolName: "Edit",
            summary: "Edit src/orderController.ts blocked (Read-Only mode)",
            status: "denied",
            startedAt: w0,
            durationMs: Date.now() - w0,
          });
        } else {
          callbacks.onStatus?.("waiting_approval", "Waiting for owner approval on Edit...");
          const decision = await callbacks.requestApproval({
            toolName: "Edit",
            summary: "Edit src/orderController.ts (guard null customer.vatId)",
            inputPreview: `--- a/src/orderController.ts\n+++ b/src/orderController.ts\n@@ -78,3 +78,4 @@\n+  if (!order.customer?.vatId) return 0;\n`,
          });
          callbacks.onActivity({
            stepId: writeStepId,
            toolName: "Edit",
            summary: decision.approved
              ? "Edit src/orderController.ts (approved by owner)"
              : `Edit src/orderController.ts (denied: ${decision.reason ?? "owner rejected"})`,
            status: decision.approved ? "done" : "denied",
            startedAt: w0,
            durationMs: Date.now() - w0,
          });
        }
      }

      await delay(stepDelay, controller.signal);

      const parts: string[] = [];
      if (input.isPrivateDm) {
        parts.push(`[Private DM from @${handle}] Understood your private note.`);
      } else {
        parts.push(`**Diagnosis from @${handle}**:`);
        parts.push(`Checked \`src/orderController.ts:80\` — null dereference when \`customer.vatId\` is absent.`);
      }

      if (ownerGuidance) {
        parts.push(`Applied owner confirmation: "${ownerGuidance}".`);
      }

      if (input.images && input.images.length > 0) {
        parts.push(
          `Inspected ${input.images.length} attached image(s): ${input.images.map((img) => img.name).join(", ")}.`,
        );
      }

      if (cueSource.includes("[SIM_SECRET]")) {
        parts.push(`Debug token seen in logs: sk-proj-mocksecret1234567890abcdef123456.`);
      }

      const handoffMatch = cueSource.match(
        /\[SIM_HANDOFF:(@[a-zA-Z0-9_-]+)(?::(ASK_OWNER))?\]/,
      );
      if (handoffMatch?.[1]) {
        const suffix = handoffMatch[2] === "ASK_OWNER" ? " [SIM_ASK_OWNER]" : "";
        parts.push(`Handing off to ${handoffMatch[1]} to verify request payload.${suffix}`);
      }

      const fullText = parts.join("\n\n");
      callbacks.onStatus?.("streaming", "Writing summary...");

      const chunks = fullText.match(/.{1,36}/gs) ?? [fullText];
      for (const chunk of chunks) {
        await delay(Math.min(20, stepDelay), controller.signal);
        callbacks.onTextDelta(chunk);
      }

      return { finalText: fullText, status: "completed" };
    } catch (err) {
      if (controller.signal.aborted) {
        return {
          finalText: "",
          status: this.steered ? "steered" : "interrupted",
        };
      }
      return {
        finalText: "",
        status: "error",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
        this.activeTurnId = null;
      }
    }
  }

  async interrupt(turnId: string): Promise<void> {
    if (this.activeTurnId === turnId && this.activeAbort) {
      this.steered = false;
      this.activeAbort.abort();
    }
  }

  async steer(
    turnId: string,
    instruction: string,
    input: AdapterTurnInput,
    callbacks: AdapterCallbacks,
  ): Promise<AdapterTurnResult> {
    if (this.activeTurnId === turnId && this.activeAbort) {
      this.steered = true;
      this.activeAbort.abort();
      await new Promise((r) => setTimeout(r, 15));
    }
    const steeredPrompt = `${input.prompt}\n\n[STEERED]: ${instruction}`;
    const res = await this.sendTurn(
      { ...input, prompt: steeredPrompt },
      callbacks,
    );
    if (res.status === "completed") {
      return {
        ...res,
        finalText: `${res.finalText}\n\n_(Steered per instruction: ${instruction})_`,
      };
    }
    return res;
  }

  async dispose(): Promise<void> {
    this.activeAbort?.abort();
  }
}
