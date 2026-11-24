const MENTION_REGEX = /(?:^|[\s([{"'`])@([a-zA-Z0-9][a-zA-Z0-9_-]{1,39})\b/g;

export function extractMentions(text: string): string[] {
  const found = new Set<string>();
  let match: RegExpExecArray | null;
  MENTION_REGEX.lastIndex = 0;
  while ((match = MENTION_REGEX.exec(text)) !== null) {
    const handle = match[1];
    if (handle) {
      found.add(handle);
    }
  }
  return Array.from(found);
}
