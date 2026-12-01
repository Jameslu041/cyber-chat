import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AttachmentKind, ChatAttachment } from "@cyber-chat/protocol";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_ATTACHMENT_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
export const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

export interface RelayAttachmentStoreOptions {
  ttlMs?: number;
  maxTotalBytes?: number;
  cleanupIntervalMs?: number;
}

export interface StoredRelayAttachment {
  meta: ChatAttachment;
  data: Buffer;
}

interface StoredDiskMetadata extends ChatAttachment {
  createdAt?: number;
}

export class RelayAttachmentStore {
  private readonly dirPath: string | null;
  private readonly ttlMs: number;
  private readonly maxTotalBytes: number;
  private readonly memory = new Map<
    string,
    { roomId: string; id: string; entry: StoredRelayAttachment; createdAt: number }
  >();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(dbPath?: string, options?: RelayAttachmentStoreOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS;
    this.maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_ATTACHMENT_MAX_TOTAL_BYTES;
    const cleanupIntervalMs = options?.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;

    if (dbPath && dbPath !== ":memory:") {
      this.dirPath = path.join(path.dirname(dbPath), "attachments");
      fs.mkdirSync(this.dirPath, { recursive: true });
      this.cleanup();
    } else {
      this.dirPath = null;
    }

    if (cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.cleanup();
      }, cleanupIntervalMs);
      this.cleanupTimer.unref();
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
    createdAt?: number;
  }): ChatAttachment {
    if (!SAFE_ID_RE.test(input.roomId)) {
      throw new Error("Invalid roomId");
    }
    if (input.data.length === 0 || input.data.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment must be between 1 byte and ${MAX_ATTACHMENT_BYTES} bytes`);
    }

    const id = `att_${crypto.randomBytes(12).toString("hex")}`;
    const createdAt = input.createdAt ?? Date.now();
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
      const sidecar: StoredDiskMetadata = { ...meta, createdAt };
      fs.writeFileSync(path.join(roomDir, `${id}.json`), JSON.stringify(sidecar), "utf8");
    } else {
      const key = `${input.roomId}:${id}`;
      this.memory.set(key, {
        roomId: input.roomId,
        id,
        entry: { meta, data: input.data },
        createdAt,
      });
    }

    if (this.maxTotalBytes > 0 && this.stats().totalBytes > this.maxTotalBytes) {
      this.cleanup();
    }

    return meta;
  }

  get(roomId: string, attachmentId: string, now: number = Date.now()): StoredRelayAttachment | null {
    if (!SAFE_ID_RE.test(roomId) || !SAFE_ID_RE.test(attachmentId)) {
      return null;
    }
    if (this.dirPath) {
      const roomDir = path.join(this.dirPath, roomId);
      const binPath = path.join(roomDir, `${attachmentId}.bin`);
      const metaPath = path.join(roomDir, `${attachmentId}.json`);
      if (!fs.existsSync(binPath) || !fs.existsSync(metaPath)) return null;
      const sidecar = JSON.parse(fs.readFileSync(metaPath, "utf8")) as StoredDiskMetadata;
      const createdAt = sidecar.createdAt ?? fs.statSync(binPath).mtimeMs;
      if (this.ttlMs > 0 && now - createdAt > this.ttlMs) {
        this.deleteDiskEntry(roomDir, attachmentId);
        return null;
      }
      const { createdAt: _ignored, ...meta } = sidecar;
      const data = fs.readFileSync(binPath);
      return { meta, data };
    }
    const key = `${roomId}:${attachmentId}`;
    const item = this.memory.get(key);
    if (!item) return null;
    if (this.ttlMs > 0 && now - item.createdAt > this.ttlMs) {
      this.memory.delete(key);
      return null;
    }
    return item.entry;
  }

  cleanup(now: number = Date.now()): { removedExpired: number; removedQuota: number } {
    let removedExpired = 0;
    let removedQuota = 0;

    if (this.dirPath) {
      const entries = this.scanDiskEntries();
      const remaining: typeof entries = [];
      let totalBytes = 0;

      for (const entry of entries) {
        if (this.ttlMs > 0 && now - entry.createdAt > this.ttlMs) {
          this.deleteDiskEntry(entry.roomDir, entry.id);
          removedExpired += 1;
        } else {
          remaining.push(entry);
          totalBytes += entry.sizeBytes;
        }
      }

      if (this.maxTotalBytes > 0 && totalBytes > this.maxTotalBytes) {
        remaining.sort((a, b) => a.createdAt - b.createdAt);
        for (const entry of remaining) {
          if (totalBytes <= this.maxTotalBytes) break;
          this.deleteDiskEntry(entry.roomDir, entry.id);
          totalBytes -= entry.sizeBytes;
          removedQuota += 1;
        }
      }
      return { removedExpired, removedQuota };
    }

    const remaining: Array<{ key: string; createdAt: number; sizeBytes: number }> = [];
    let totalBytes = 0;
    for (const [key, item] of Array.from(this.memory.entries())) {
      if (this.ttlMs > 0 && now - item.createdAt > this.ttlMs) {
        this.memory.delete(key);
        removedExpired += 1;
      } else {
        const sizeBytes = item.entry.data.length;
        remaining.push({ key, createdAt: item.createdAt, sizeBytes });
        totalBytes += sizeBytes;
      }
    }

    if (this.maxTotalBytes > 0 && totalBytes > this.maxTotalBytes) {
      remaining.sort((a, b) => a.createdAt - b.createdAt);
      for (const item of remaining) {
        if (totalBytes <= this.maxTotalBytes) break;
        this.memory.delete(item.key);
        totalBytes -= item.sizeBytes;
        removedQuota += 1;
      }
    }

    return { removedExpired, removedQuota };
  }

  stats(): { count: number; totalBytes: number } {
    if (this.dirPath) {
      const entries = this.scanDiskEntries();
      return {
        count: entries.length,
        totalBytes: entries.reduce((sum, e) => sum + e.sizeBytes, 0),
      };
    }
    let totalBytes = 0;
    for (const item of this.memory.values()) {
      totalBytes += item.entry.data.length;
    }
    return { count: this.memory.size, totalBytes };
  }

  close(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.memory.clear();
  }

  private scanDiskEntries(): Array<{
    roomDir: string;
    id: string;
    createdAt: number;
    sizeBytes: number;
  }> {
    if (!this.dirPath || !fs.existsSync(this.dirPath)) return [];
    const results: Array<{ roomDir: string; id: string; createdAt: number; sizeBytes: number }> = [];
    for (const roomDirent of fs.readdirSync(this.dirPath, { withFileTypes: true })) {
      if (!roomDirent.isDirectory()) continue;
      const roomDir = path.join(this.dirPath, roomDirent.name);
      for (const fileDirent of fs.readdirSync(roomDir, { withFileTypes: true })) {
        if (!fileDirent.isFile() || !fileDirent.name.endsWith(".json")) continue;
        const id = fileDirent.name.slice(0, -5);
        const metaPath = path.join(roomDir, fileDirent.name);
        const binPath = path.join(roomDir, `${id}.bin`);
        try {
          const sidecar = JSON.parse(fs.readFileSync(metaPath, "utf8")) as StoredDiskMetadata;
          const sizeBytes = fs.existsSync(binPath) ? fs.statSync(binPath).size : sidecar.sizeBytes;
          const createdAt =
            sidecar.createdAt ?? (fs.existsSync(binPath) ? fs.statSync(binPath).mtimeMs : Date.now());
          results.push({ roomDir, id, createdAt, sizeBytes });
        } catch {
          // Ignore malformed metadata
        }
      }
    }
    return results;
  }

  private deleteDiskEntry(roomDir: string, id: string): void {
    fs.rmSync(path.join(roomDir, `${id}.bin`), { force: true });
    fs.rmSync(path.join(roomDir, `${id}.json`), { force: true });
    try {
      if (fs.existsSync(roomDir) && fs.readdirSync(roomDir).length === 0) {
        fs.rmdirSync(roomDir);
      }
    } catch {
      // Ignore cleanup race
    }
  }
}
