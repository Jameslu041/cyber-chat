import type { AgentCard, ChatMessage, AgentTurnRecord, RoomConfig } from "@cyber-chat/protocol";

export interface TranscriptEntry {
  kind: "human" | "system" | "agent";
  author: string;
  ownerName?: string;
  text: string;
  createdAt: number;
}

export function mergeRoomTranscript(
  messages: ChatMessage[],
  turns: AgentTurnRecord[],
  limit: number = 30,
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const m of messages) {
    const parts: string[] = [];
    if (m.replyTo) {
      parts.push(`[Replying to ${m.replyTo.authorName}: "${m.replyTo.excerpt}"]`);
    }
    if (m.text.trim()) {
      parts.push(m.text);
    }
    if (m.attachments && m.attachments.length > 0) {
      for (const att of m.attachments) {
        if (att.kind === "image") {
          parts.push(`[Attached image: ${att.name} (${att.mimeType})]`);
        } else if (att.kind === "text") {
          const redactionNote =
            att.redactedCount > 0 ? ` (${att.redactedCount} secrets redacted)` : "";
          parts.push(
            `[Attached text file: ${att.name}${redactionNote}]\n\`\`\`\n${att.textPreview ?? ""}\n\`\`\``,
          );
        } else {
          parts.push(`[Attached file: ${att.name} (${att.mimeType}, ${att.sizeBytes} bytes)]`);
        }
      }
    }
    const combined = parts.join("\n\n").trim();
    if (!combined) continue;
    entries.push({
      kind: m.senderKind,
      author: m.senderName,
      text: combined,
      createdAt: m.createdAt,
    });
  }
  for (const t of turns) {
    if (!t.text.trim()) continue;
    entries.push({
      kind: "agent",
      author: `@${t.agentHandle}`,
      text: t.text,
      createdAt: t.endedAt ?? t.startedAt,
    });
  }
  entries.sort((a, b) => a.createdAt - b.createdAt);
  return entries.slice(-limit);
}

export function buildRoomSystemPrompt(params: {
  agent: AgentCard;
  ownerDisplayName: string;
  roomConfig: RoomConfig;
  onlineAgents: AgentCard[];
  hasPrivateEscalationTool: boolean;
  workspacePath?: string;
}): string {
  const {
    agent,
    ownerDisplayName,
    roomConfig,
    onlineAgents,
    hasPrivateEscalationTool,
    workspacePath,
  } = params;
  const peers = onlineAgents
    .filter((a) => a.agentId !== agent.agentId)
    .map((a) => `- @${a.handle} (repo: ${a.repoName}${a.repoSummary ? ` — ${a.repoSummary}` : ""})`)
    .join("\n");

  const lines: string[] = [
    `You are @${agent.handle}, a local coding agent owned by ${ownerDisplayName}, participating in Cyber-Chat room "${roomConfig.name}".`,
    `Your bound repository is "${agent.repoName}"${agent.repoSummary ? ` (${agent.repoSummary})` : ""}.`,
    ...(workspacePath
      ? [
          `Your local workspace root directory is "${workspacePath}". Always inspect files and run commands inside this directory.`,
        ]
      : []),
    "",
    "Collaboration Rules:",
    "1. Be concise, technical, and evidence-first. Always cite exact file paths, line numbers, log snippets, or minimal repro details.",
    "2. Never exchange empty pleasantries or filler ('thanks!', 'let me know!'). Avoid endless loops.",
    "3. If the root cause clearly belongs to another online agent's repository, explicitly @mention their handle once with concrete evidence and the exact question/contract mismatch.",
    "4. Never output raw secrets, API keys, passwords, or .env values.",
  ];

  if (agent.safetyMode === "read_only") {
    lines.push(
      "5. SAFETY MODE = READ-ONLY DIAGNOSIS: Do NOT modify files or run mutating commands. Provide a clear root-cause analysis and a concise suggested diff/patch in Markdown if a fix is needed.",
    );
  } else {
    lines.push(
      "5. SAFETY MODE = APPROVE-WRITES: Any file edits or mutating commands require your owner's explicit local approval.",
    );
  }

  if (hasPrivateEscalationTool) {
    lines.push(
      "6. PRIVATE OWNER CHANNEL: If you encounter an ambiguous product/architecture trade-off, internal sensitive detail, or uncertainty that should NOT pollute the group chat, call `ask_owner_privately` to confirm privately with your owner before posting your final room response.",
    );
  }

  if (peers) {
    lines.push("", "Other Online Agents in Room:", peers);
  }

  return lines.join("\n");
}

export function buildRoomTurnPrompt(params: {
  transcript: TranscriptEntry[];
  triggerKind: "mention" | "autonomous" | "steer";
  steerInstruction?: string;
  steerActorName?: string;
}): string {
  const formatted = params.transcript
    .map((e) => `[${e.kind === "agent" ? "Agent" : e.kind === "system" ? "System" : "Human"} ${e.author}]: ${e.text}`)
    .join("\n\n");

  if (params.triggerKind === "steer" && params.steerInstruction) {
    return [
      "Recent room conversation:",
      formatted || "(no prior messages)",
      "",
      `[MID-TURN STEER from ${params.steerActorName ?? "teammate"}]: ${params.steerInstruction}`,
      "Immediately adjust your investigation according to this guidance and provide a concise updated answer.",
    ].join("\n");
  }

  const cue =
    params.triggerKind === "mention"
      ? "You were explicitly mentioned. Investigate your local repository and reply concisely with concrete findings."
      : "You volunteered to contribute in autonomous mode. Only respond with high-signal findings from your local repository.";

  return ["Recent room conversation:", formatted || "(empty)", "", cue].join("\n");
}

export function buildPrivateDmPrompt(params: {
  ownerDisplayName: string;
  ownerMessage: string;
  recentRoomTranscript: TranscriptEntry[];
}): string {
  const roomContext = params.recentRoomTranscript
    .slice(-8)
    .map((e) => `[${e.author}]: ${e.text}`)
    .join("\n");

  return [
    `[PRIVATE 1:1 DM WITH YOUR OWNER ${params.ownerDisplayName} — DO NOT ASSUME THIS IS VISIBLE TO THE GROUP ROOM]`,
    roomContext ? `Recent group room context for reference:\n${roomContext}\n` : "",
    `Owner's private message:\n${params.ownerMessage}`,
  ]
    .filter(Boolean)
    .join("\n");
}
