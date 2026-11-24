import readline from "node:readline";

/**
 * Lightweight local stdio MCP server spawned by Codex / Claude Code / ACP agents.
 * Exposes a single private tool: `ask_owner_privately`, which posts to the parent
 * Cyber-Chat Daemon loopback endpoint and blocks until the owner replies privately.
 *
 * Environment variables set by Cyber-Chat Daemon:
 * - CYBER_CHAT_ESCALATION_URL (e.g. http://127.0.0.1:<port>/internal/escalate)
 * - CYBER_CHAT_INTERNAL_TOKEN (loopback auth token)
 * - CYBER_CHAT_AGENT_ID
 */

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const escalationUrl = process.env.CYBER_CHAT_ESCALATION_URL ?? "";
const internalToken = process.env.CYBER_CHAT_INTERNAL_TOKEN ?? "";
const agentId = process.env.CYBER_CHAT_AGENT_ID ?? "";

function writeResponse(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const TOOL_DEFINITION = {
  name: "ask_owner_privately",
  description:
    "Ask your human owner a private confirmation question in your 1:1 local DM channel without posting anything to the group chat. Use this when hitting an ambiguous trade-off, internal/sensitive clue, or decision point that should not pollute the shared room.",
  inputSchema: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "Concise question for your owner.",
      },
      options: {
        type: "array",
        items: { type: "string" },
        description: "Optional 2-4 suggested quick-reply choices for the owner.",
      },
      contextSummary: {
        type: "string",
        description: "Brief context (file/line/trade-off) visible only to your owner.",
      },
    },
    required: ["question"],
  },
};

async function handleToolCall(args: Record<string, unknown>): Promise<{
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}> {
  if (!escalationUrl || !internalToken || !agentId) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Private owner channel is not configured for this session.",
        },
      ],
    };
  }

  const question = typeof args.question === "string" ? args.question.trim() : "";
  const options = Array.isArray(args.options)
    ? args.options.filter((v): v is string => typeof v === "string").slice(0, 6)
    : undefined;
  const contextSummary =
    typeof args.contextSummary === "string" ? args.contextSummary.trim() : undefined;

  if (!question) {
    return {
      isError: true,
      content: [{ type: "text", text: "Missing required parameter: question" }],
    };
  }

  try {
    const res = await fetch(escalationUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${internalToken}`,
      },
      body: JSON.stringify({ agentId, question, options, contextSummary }),
    });
    const data = (await res.json()) as { replyText?: string; error?: string };
    if (!res.ok) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: data.error ?? `Escalation failed with HTTP ${res.status}`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `Owner private reply: ${data.replyText ?? "(no reply)"}`,
        },
      ],
    };
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Failed to reach owner private channel: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }
}

export function runOwnerDmMcpServer(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      return;
    }

    if (req.method === "initialize") {
      writeResponse({
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "cyber-chat-owner-dm", version: "0.1.0" },
        },
      });
      return;
    }

    if (req.method === "notifications/initialized" || req.id === undefined) {
      return;
    }

    if (req.method === "tools/list") {
      writeResponse({
        jsonrpc: "2.0",
        id: req.id,
        result: { tools: [TOOL_DEFINITION] },
      });
      return;
    }

    if (req.method === "tools/call") {
      const params = req.params ?? {};
      const toolName = String(params.name ?? "");
      if (toolName !== "ask_owner_privately") {
        writeResponse({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        });
        return;
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const result = await handleToolCall(args);
      writeResponse({
        jsonrpc: "2.0",
        id: req.id,
        result,
      });
      return;
    }

    writeResponse({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  });
}

// Execute immediately if launched directly as a standalone MCP stdio process
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("owner-dm-mcp.js") || process.argv[1].endsWith("owner-dm-mcp.ts"));
if (isDirectRun) {
  runOwnerDmMcpServer();
}
