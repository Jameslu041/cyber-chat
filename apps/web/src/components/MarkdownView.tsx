import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

interface MarkdownViewProps {
  text: string;
  className?: string;
}

export interface DiffOrCodeBlockProps {
  code: string;
  lang?: string;
  maxHeightClass?: string;
}

const CODE_TOKEN_RE =
  /(\[REDACTED:[a-z0-9_]+\]|\/\/.*$|(?<=^|\s)#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:import|export|from|const|let|var|function|async|await|return|if|else|elif|for|while|switch|case|default|break|continue|try|catch|finally|throw|new|class|interface|type|extends|implements|def|fn|pub|struct|enum|impl|match|use|SELECT|FROM|WHERE|JOIN|INSERT|UPDATE|DELETE)\b|\b(?:true|false|null|undefined|None|True|False|\d+(?:\.\d+)?)\b|\b[A-Z][A-Za-z0-9_]{2,}\b)/gm;

function isUnifiedDiff(code: string, lang?: string): boolean {
  const lower = (lang ?? "").toLowerCase();
  if (lower === "diff" || lower === "patch") return true;
  if (lower && lower !== "text") return false;
  return (
    /^diff --git /m.test(code) ||
    (/^---\s+\S+/m.test(code) && /^\+\+\+\s+\S+/m.test(code)) ||
    /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m.test(code)
  );
}

function highlightCodeLine(line: string): React.ReactNode[] {
  if (!line) return [" "];
  const nodes: React.ReactNode[] = [];
  CODE_TOKEN_RE.lastIndex = 0;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = CODE_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    let cls = "text-zinc-200";
    if (tok.startsWith("[REDACTED:")) {
      cls =
        "rounded bg-emerald-500/20 px-1 text-emerald-300 border border-emerald-500/30 font-semibold";
    } else if (tok.startsWith("//") || tok.startsWith("#")) {
      cls = "text-zinc-500 italic";
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
      const isJsonKey = line.slice(match.index + tok.length).trimStart().startsWith(":");
      cls = isJsonKey ? "text-sky-300" : "text-amber-200";
    } else if (/^(?:true|false|null|undefined|None|True|False|\d+(?:\.\d+)?)$/.test(tok)) {
      cls = "text-orange-300";
    } else if (/^[A-Z][A-Za-z0-9_]{2,}$/.test(tok)) {
      cls = "text-cyan-300";
    } else {
      cls = "text-indigo-300 font-medium";
    }
    nodes.push(
      <span key={k++} className={cls}>
        {tok}
      </span>,
    );
    lastIdx = match.index + tok.length;
  }

  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

export const DiffOrCodeBlock: React.FC<DiffOrCodeBlockProps> = ({
  code,
  lang = "",
  maxHeightClass = "max-h-96",
}) => {
  const [copied, setCopied] = useState(false);
  const diffMode = isUnifiedDiff(code, lang);
  const lines = code.replace(/\n$/, "").split("\n");
  const displayLang = diffMode ? "diff" : lang || "code";

  const handleCopy = async () => {
    await navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/95">
      <div className="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/60 px-3 py-1">
        <span className="text-[10.5px] font-mono text-zinc-400">{displayLang}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>

      <div className={`overflow-auto ${maxHeightClass}`}>
        {diffMode ? (
          <div className="py-1.5 font-mono text-[11.5px] leading-5">
            {lines.map((line, i) => {
              let rowClass = "text-zinc-300 px-3";
              if (
                line.startsWith("diff --git") ||
                line.startsWith("index ") ||
                line.startsWith("--- ") ||
                line.startsWith("+++ ")
              ) {
                rowClass = "bg-zinc-900/90 text-zinc-400 font-semibold px-3";
              } else if (line.startsWith("@@")) {
                rowClass = "bg-indigo-500/12 text-indigo-300 px-3";
              } else if (line.startsWith("+")) {
                rowClass = "bg-emerald-500/12 text-emerald-300 px-3";
              } else if (line.startsWith("-")) {
                rowClass = "bg-rose-500/12 text-rose-300 px-3";
              }
              return (
                <div key={i} className={`${rowClass} whitespace-pre`}>
                  {line || " "}
                </div>
              );
            })}
          </div>
        ) : (
          <pre className="p-3 text-[12px] leading-5 text-zinc-200 font-mono">
            <code>
              {lines.map((line, i) => (
                <div key={i} className="whitespace-pre">
                  {highlightCodeLine(line)}
                </div>
              ))}
            </code>
          </pre>
        )}
      </div>
    </div>
  );
};

function renderInline(line: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const tokenRe =
    /(\[[^\]]+\]\((?:https?:\/\/|file:\/\/|\/|\.\.?\/)[^\s)]+\)|`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|(?<![A-Za-z0-9_])_(?!_)(.+?)(?<!_)_(?![A-Za-z0-9_])|@[a-zA-Z0-9][a-zA-Z0-9_-]{1,39}|\[REDACTED:[a-z0-9_]+\])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("[") && token.includes("](") && token.endsWith(")")) {
      const sep = token.indexOf("](");
      const label = token.slice(1, sep);
      const href = token.slice(sep + 2, -1);
      if (href.startsWith("http://") || href.startsWith("https://")) {
        parts.push(
          <a
            key={key++}
            href={href}
            target="_blank"
            rel="noreferrer noopener"
            className="text-indigo-300 underline decoration-indigo-500/50 hover:text-indigo-200"
          >
            {label}
          </a>,
        );
      } else {
        parts.push(
          <code
            key={key++}
            title={href}
            className="rounded bg-zinc-800/90 px-1.5 py-0.5 text-[12px] text-sky-200 border border-zinc-700/60"
          >
            {label}
          </code>,
        );
      }
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code
          key={key++}
          className="rounded bg-zinc-800/90 px-1.5 py-0.5 text-[12px] text-amber-200 border border-zinc-700/60"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(
        <strong key={key++} className="font-semibold text-zinc-100">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (
      (token.startsWith("*") && token.endsWith("*")) ||
      (token.startsWith("_") && token.endsWith("_"))
    ) {
      parts.push(
        <em key={key++} className="italic text-zinc-300">
          {token.slice(1, -1)}
        </em>,
      );
    } else if (token.startsWith("@")) {
      parts.push(
        <span
          key={key++}
          className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[12px] font-medium text-indigo-300 border border-indigo-500/30"
        >
          {token}
        </span>,
      );
    } else if (token.startsWith("[REDACTED:")) {
      parts.push(
        <span
          key={key++}
          className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-mono text-emerald-300 border border-emerald-500/30"
        >
          {token}
        </span>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function renderProseBlock(block: string, blockKey: number): React.ReactNode {
  const lines = block.split("\n");
  const elements: React.ReactNode[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      elements.push(<div key={`${blockKey}-${i}`} className="h-1" />);
      continue;
    }

    // Markdown table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      lines[i + 1]!.includes("|") &&
      isTableSeparator(lines[i + 1]!)
    ) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      i -= 1;
      elements.push(
        <div
          key={`${blockKey}-tbl-${i}`}
          className="overflow-x-auto rounded-lg border border-zinc-800 my-1"
        >
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-zinc-900/90 text-zinc-200 border-b border-zinc-800">
              <tr>
                {headers.map((h, hIdx) => (
                  <th key={hIdx} className="px-3 py-1.5 font-semibold">
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {rows.map((row, rIdx) => (
                <tr key={rIdx} className="bg-zinc-950/50">
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} className="px-3 py-1.5 text-zinc-300">
                      {renderInline(row[cIdx] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2]!;
      const cls =
        level === 1
          ? "text-base font-semibold text-zinc-50 pt-1"
          : level === 2
            ? "text-sm font-semibold text-zinc-100 pt-0.5"
            : "text-[13.5px] font-semibold text-zinc-200";
      elements.push(
        <div key={`${blockKey}-${i}`} className={cls}>
          {renderInline(content)}
        </div>,
      );
      continue;
    }

    // Blockquote
    if (line.startsWith("> ")) {
      elements.push(
        <blockquote
          key={`${blockKey}-${i}`}
          className="border-l-2 border-indigo-500/50 pl-3 text-zinc-300/90 italic"
        >
          {renderInline(line.slice(2))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (line.startsWith("- ") || line.startsWith("* ")) {
      elements.push(
        <div key={`${blockKey}-${i}`} className="flex gap-2 pl-1">
          <span className="text-zinc-500 select-none">•</span>
          <span className="flex-1 break-words">{renderInline(line.slice(2))}</span>
        </div>,
      );
      continue;
    }

    // Ordered list
    const olMatch = line.match(/^(\d+\.)\s+(.+)$/);
    if (olMatch) {
      elements.push(
        <div key={`${blockKey}-${i}`} className="flex gap-2 pl-1">
          <span className="text-zinc-400 font-mono text-xs select-none pt-0.5">
            {olMatch[1]}
          </span>
          <span className="flex-1 break-words">{renderInline(olMatch[2]!)}</span>
        </div>,
      );
      continue;
    }

    elements.push(
      <p key={`${blockKey}-${i}`} className="break-words whitespace-pre-wrap">
        {renderInline(line)}
      </p>,
    );
  }

  return (
    <div key={blockKey} className="space-y-1">
      {elements}
    </div>
  );
}

export const MarkdownView: React.FC<MarkdownViewProps> = ({ text, className = "" }) => {
  // Split closed fenced blocks; also handle an unclosed trailing fence gracefully during streaming
  const blocks: Array<{ kind: "code" | "prose"; lang?: string; content: string }> = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      blocks.push({ kind: "prose", content: text.slice(lastIdx, match.index) });
    }
    blocks.push({ kind: "code", lang: match[1] ?? "", content: match[2] ?? "" });
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < text.length) {
    const tail = text.slice(lastIdx);
    const openFence = tail.match(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*)$/);
    if (openFence && openFence.index !== undefined) {
      if (openFence.index > 0) {
        blocks.push({ kind: "prose", content: tail.slice(0, openFence.index) });
      }
      blocks.push({ kind: "code", lang: openFence[1] ?? "", content: openFence[2] ?? "" });
    } else {
      blocks.push({ kind: "prose", content: tail });
    }
  }

  return (
    <div className={`space-y-2 text-[13.5px] leading-relaxed text-zinc-200 ${className}`}>
      {blocks.map((block, idx) =>
        block.kind === "code" ? (
          <DiffOrCodeBlock key={idx} code={block.content} lang={block.lang} />
        ) : (
          renderProseBlock(block.content, idx)
        ),
      )}
    </div>
  );
};
