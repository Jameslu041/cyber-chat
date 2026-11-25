import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AttachmentKind, ChatAttachment } from "@cyber-chat/protocol";

export const MAX_LOCAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

const VISION_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sql",
  ".md",
  ".markdown",
  ".log",
  ".txt",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".xml",
  ".csv",
  ".diff",
  ".patch",
  ".sh",
  ".bash",
  ".zsh",
  ".css",
  ".scss",
  ".html",
]);

export function classifyAttachmentKind(name: string, mimeType: string): AttachmentKind {
  const lowerMime = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  const ext = path.extname(name).toLowerCase();
  if (
    lowerMime.startsWith("image/") &&
    !lowerMime.includes("svg") &&
    [".png", ".jpg", ".jpeg", ".webp", ".gif", ""].includes(ext)
  ) {
    return "image";
  }
  if (
    lowerMime.startsWith("text/") ||
    lowerMime === "application/json" ||
    lowerMime === "application/xml" ||
    lowerMime === "application/javascript" ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    return "text";
  }
  return "file";
}

export function isSupportedVisionMime(
  mimeType: string,
): mimeType is "image/png" | "image/jpeg" | "image/gif" | "image/webp" {
  return VISION_MIME_TYPES.has(mimeType.toLowerCase().split(";")[0]?.trim() ?? "");
}

function safeExtForAttachment(meta: ChatAttachment): string {
  const ext = path.extname(meta.name).replace(/[^a-zA-Z0-9.]/g, "").slice(0, 12);
  if (ext) return ext;
  switch (meta.mimeType.toLowerCase()) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "text/plain":
      return ".txt";
    default:
      return ".bin";
  }
}

export interface CachedAttachmentEntry {
  meta: ChatAttachment;
  localPath: string;
}

export class LocalAttachmentStore {
  private readonly dirPath: string;
  private readonly isTempDir: boolean;
  private readonly entries = new Map<string, CachedAttachmentEntry>();

  constructor(dbPath?: string) {
    if (dbPath && dbPath !== ":memory:") {
      this.dirPath = path.join(path.dirname(dbPath), "attachments");
      this.isTempDir = false;
      fs.mkdirSync(this.dirPath, { recursive: true });
    } else {
      this.dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "cyber-chat-att-"));
      this.isTempDir = true;
    }
  }

  put(meta: ChatAttachment, data: Buffer): CachedAttachmentEntry {
    if (!SAFE_ID_RE.test(meta.id)) {
      throw new Error("Invalid attachment id");
    }
    const ext = safeExtForAttachment(meta);
    const localPath = path.join(this.dirPath, `${meta.id}${ext}`);
    fs.writeFileSync(localPath, data);
    if (!this.isTempDir) {
      fs.writeFileSync(
        path.join(this.dirPath, `${meta.id}.json`),
        JSON.stringify({ meta, localPath }),
        "utf8",
      );
    }
    const entry: CachedAttachmentEntry = { meta, localPath };
    this.entries.set(meta.id, entry);
    return entry;
  }

  get(attachmentId: string): (CachedAttachmentEntry & { data: Buffer }) | null {
    if (!SAFE_ID_RE.test(attachmentId)) return null;

    const cached = this.entries.get(attachmentId);
    if (cached && fs.existsSync(cached.localPath)) {
      return {
        ...cached,
        data: fs.readFileSync(cached.localPath),
      };
    }

    const metaPath = path.join(this.dirPath, `${attachmentId}.json`);
    if (fs.existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as CachedAttachmentEntry;
        if (parsed.localPath && fs.existsSync(parsed.localPath)) {
          this.entries.set(attachmentId, parsed);
          return {
            ...parsed,
            data: fs.readFileSync(parsed.localPath),
          };
        }
      } catch {
        // Ignore corrupt sidecar
      }
    }
    return null;
  }

  createNewId(): string {
    return `att_${crypto.randomBytes(12).toString("hex")}`;
  }

  dispose(): void {
    this.entries.clear();
    if (this.isTempDir) {
      fs.rmSync(this.dirPath, { recursive: true, force: true });
    }
  }
}
