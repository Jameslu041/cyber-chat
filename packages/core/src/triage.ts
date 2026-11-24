import type { LocalMountedAgent } from "@cyber-chat/protocol";

export interface TriageDecision {
  shouldSpeak: boolean;
  confidence: number;
  reason: string;
}

export interface TriageInput {
  agent: Pick<LocalMountedAgent, "handle" | "repoName" | "repoSummary" | "keywords">;
  messageText: string;
  senderHandleOrName: string;
}

export interface TriageEvaluator {
  evaluate(input: TriageInput): Promise<TriageDecision>;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "have",
  "repo",
  "service",
  "code",
  "project",
  "app",
]);

function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .split(/[^a-z0-9_\u4e00-\u9fff]+/i)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

export class RuleTriageGate implements TriageEvaluator {
  constructor(private readonly minConfidence: number = 0.45) {}

  async evaluate(input: TriageInput): Promise<TriageDecision> {
    const textLower = input.messageText.toLowerCase();
    const repoTokens = new Set([
      ...tokenize(input.agent.repoName),
      ...tokenize(input.agent.repoSummary),
      ...input.agent.keywords.map((k) => k.toLowerCase().trim()).filter(Boolean),
    ]);

    if (repoTokens.size === 0) {
      return { shouldSpeak: false, confidence: 0, reason: "No repository keywords configured" };
    }

    const matched: string[] = [];
    for (const token of repoTokens) {
      if (textLower.includes(token)) {
        matched.push(token);
      }
    }

    if (matched.length === 0) {
      return { shouldSpeak: false, confidence: 0, reason: "No domain overlap detected" };
    }

    // Weight repoName direct hit heavily, plus cumulative matched keywords
    let score = 0.35 + Math.min(0.45, matched.length * 0.18);
    if (textLower.includes(input.agent.repoName.toLowerCase())) {
      score += 0.2;
    }
    // Boost slightly if message looks like a bug/error report
    if (/(?:error|exception|500|404|timeout|crash|bug|stack|trace|报错|异常|失败)/i.test(input.messageText)) {
      score += 0.08;
    }

    const confidence = Math.min(0.98, Number(score.toFixed(2)));
    const shouldSpeak = confidence >= this.minConfidence;
    return {
      shouldSpeak,
      confidence,
      reason: `Matched domain terms: ${matched.slice(0, 5).join(", ")}`,
    };
  }
}
