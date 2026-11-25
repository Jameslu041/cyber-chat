import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AttachmentKind, ChatAttachment } from "@cyber-chat/protocol";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const MAX_IN_MEMORY_BLOBS = 200;

export interface StoredRelayAttachment {
  meta: ChatAttachment;
  data: Buffer;
}

export class RelayAttachmentStore {
  private readonly dirPath: string | null;
  private readonly memory = new Map<string, { roomId: string; entry: StoredRelayAttachment }>();

  constructor(dbPath?: string) {
    if (dbPath && dbPath !== ":memory:") {
      this.dirPath = path.join(path.dirname(dbPath), "attachments");
      fs.mkdirSync(this.dirPath, { recursive: true });
    } else {
      this.dirPath = null;
    }
  }

  save(input: {
    roomId: string;
    name: string;
    mimeType: string;
    kind: AttachmentKind;
    data: Buffer;
    redactedCount?: number;
    textPreview?: string;
  }): ChatAttachment {
    if (!SAFE_ID_RE.test(input.roomId)) {
      throw new Error("Invalid roomId");
    }
    if (input.data.length === 0 || input.data.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment must be between 1 byte and ${MAX_ATTACHMENT_BYTES} bytes`);
    }

    const id = `att_${crypto.randomBytes(12).toString("hex")}`;
    const meta: ChatAttachment = {
      id,
      kind: input.kind,
      name: input.name.slice(0, 200) || "attachment",
      mimeType: input.mimeType.slice(0, 120) || "application/octet-stream",
      sizeBytes: input.data.length,
      scope: "room",
      redactedCount: input.redactedCount ?? 0,
      ...(input.textPreview !== undefined ? { textPreview: input.textPreview.slice(0, 4000) } : {}),
    };

    if (this.dirPath) {
      const roomDir = path.join(this.dirPath, input.roomId);
      fs.mkdirSync(roomDir, { recursive: true });
      fs.writeFileSync(path.join(roomDir, `${id}.bin`), input.data);
      fs.writeFileSync(path.join(roomDir, `${id}.json`), JSON.stringify(meta), "utf8");
    } else {
      const key = `${input.roomId}:${id}`;
      this.memory.set(key, { roomId: input.roomId, entry: { meta, data: input.data } });
      while (this.memory.size > MAX_IN_MEMORY_BLOBS) {
        const oldestKey = this.memory.keys().next().value;
        if (oldestKey === undefined) break;
        this.memory.delete(oldestKey);
      }
    }

    return meta;
  }

  get(roomId: string, attachmentId: string): StoredRelayAttachment | null {
    if (!SAFE_ID_RE.test(roomId) || !SAFE_ID_RE.test(attachmentId)) {
      return null;
    }
    if (this.dirPath) {
      const binPath = path.join(this.dirPath, roomId, `${attachmentId}.bin`);
      const metaPath = path.join(this.dirPath, roomId, `${attachmentId}.json`);
      if (!fs.existsSync(binPath) || !fs.existsSync(metaPath)) return null;
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ChatAttachment;
      const data = fs.readFileSync(binPath);
      return { meta, data };
    }
    return this.memory.get(`${roomId}:${attachmentId}`)?.entry ?? null;
  }

  close(): void {
    this.memory.clear();
  }
}
