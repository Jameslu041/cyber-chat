import React from "react";

interface MarkdownViewProps {
  text: string;
  className?: string;
}

function renderInline(line: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  // Match inline code, bold, or @mentions
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|@[a-zA-Z0-9][a-zA-Z0-9_-]{1,39}|\[REDACTED:[a-z0-9_]+\])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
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

export const MarkdownView: React.FC<MarkdownViewProps> = ({ text, className = "" }) => {
  const blocks = text.split(/(```[\s\S]*?```)/g);

  return (
    <div className={`space-y-2 text-[13.5px] leading-relaxed text-zinc-200 ${className}`}>
      {blocks.map((block, idx) => {
        if (block.startsWith("```") && block.endsWith("```")) {
          const inner = block.slice(3, -3);
          const firstNewline = inner.indexOf("\n");
          const lang = firstNewline >= 0 ? inner.slice(0, firstNewline).trim() : "";
          const code = firstNewline >= 0 ? inner.slice(firstNewline + 1) : inner;
          return (
            <div
              key={idx}
              className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950/90"
            >
              {lang && (
                <div className="border-b border-zinc-800/80 px-3 py-1 text-[11px] text-zinc-500 font-mono">
                  {lang}
                </div>
              )}
              <pre className="p-3 text-[12px] leading-5 text-zinc-200 overflow-x-auto">
                <code>{code}</code>
              </pre>
            </div>
          );
        }

        const lines = block.split("\n");
        return (
          <div key={idx} className="space-y-1">
            {lines.map((line, lIdx) => {
              if (!line.trim()) return <div key={lIdx} className="h-1" />;
              if (line.startsWith("- ") || line.startsWith("* ")) {
                return (
                  <div key={lIdx} className="flex gap-2 pl-1">
                    <span className="text-zinc-500 select-none">•</span>
                    <span className="flex-1 break-words">{renderInline(line.slice(2))}</span>
                  </div>
                );
              }
              return (
                <p key={lIdx} className="break-words whitespace-pre-wrap">
                  {renderInline(line)}
                </p>
              );
            })}
          </div>
        );
      })}
    </div>
  );
};
