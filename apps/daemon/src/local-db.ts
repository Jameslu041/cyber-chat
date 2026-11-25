import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import type {
  PrivateDmMessage,
  RecentRoomEntry,
  SavedAgentPreset,
} from "@cyber-chat/protocol";

export interface AuditLogEntry {
  id: string;
  agentId: string;
  actorMemberId: string;
  actorDisplayName: string;
  action: "interrupt" | "steer" | "approval_approve" | "approval_deny" | "dm_escalation";
  accepted: boolean;
  detail: string;
  createdAt: number;
}

export class LocalDaemonDb {
  private readonly db: DatabaseSync;

  constructor(
    dbPath: string = path.join(os.homedir(), ".cyber-chat", "local.db"),
  ) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS dm_messages (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dm_agent_created ON dm_messages (agent_id, created_at);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        actor_member_id TEXT NOT NULL,
        actor_display_name TEXT NOT NULL,
        action TEXT NOT NULL,
        accepted INTEGER NOT NULL,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_presets (
        preset_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recent_rooms (
        room_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        last_joined_at INTEGER NOT NULL
      );
    `);
  }

  saveDmMessage(msg: PrivateDmMessage): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO dm_messages (id, agent_id, payload_json, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(msg.id, msg.agentId, JSON.stringify(msg), msg.createdAt);
  }

  listDmMessages(agentId: string, limit: number = 100): PrivateDmMessage[] {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM dm_messages WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(agentId, limit) as Array<{ payload_json: string }>;
    return rows.reverse().map((r) => JSON.parse(r.payload_json) as PrivateDmMessage);
  }

  appendAudit(entry: AuditLogEntry): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs (
          id, agent_id, actor_member_id, actor_display_name, action, accepted, detail, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.agentId,
        entry.actorMemberId,
        entry.actorDisplayName,
        entry.action,
        entry.accepted ? 1 : 0,
        entry.detail,
        entry.createdAt,
      );
  }

  listAuditLogs(limit: number = 50): AuditLogEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      actorMemberId: String(r.actor_member_id),
      actorDisplayName: String(r.actor_display_name),
      action: String(r.action) as AuditLogEntry["action"],
      accepted: Boolean(r.accepted),
      detail: String(r.detail),
      createdAt: Number(r.created_at),
    }));
  }

  getPreference(key: string): string | null {
    const row = this.db
      .prepare(`SELECT value FROM preferences WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setPreference(key: string, value: string): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO preferences (key, value) VALUES (?, ?)`)
      .run(key, value);
  }

  saveAgentPreset(preset: SavedAgentPreset): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agent_presets (preset_id, payload_json, updated_at) VALUES (?, ?, ?)`,
      )
      .run(preset.presetId, JSON.stringify(preset), preset.updatedAt);
  }

  listAgentPresets(limit: number = 20): SavedAgentPreset[] {
    const rows = this.db
      .prepare(`SELECT payload_json FROM agent_presets ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as SavedAgentPreset);
  }

  deleteAgentPreset(presetId: string): void {
    this.db.prepare(`DELETE FROM agent_presets WHERE preset_id = ?`).run(presetId);
  }

  saveRecentRoom(entry: RecentRoomEntry): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO recent_rooms (room_id, payload_json, last_joined_at) VALUES (?, ?, ?)`,
      )
      .run(entry.roomId, JSON.stringify(entry), entry.lastJoinedAt);
  }

  listRecentRooms(limit: number = 10): RecentRoomEntry[] {
    const rows = this.db
      .prepare(`SELECT payload_json FROM recent_rooms ORDER BY last_joined_at DESC LIMIT ?`)
      .all(limit) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as RecentRoomEntry);
  }

  deleteRecentRoom(roomId: string): void {
    this.db.prepare(`DELETE FROM recent_rooms WHERE room_id = ?`).run(roomId);
  }

  close(): void {
    this.db.close();
  }
}
