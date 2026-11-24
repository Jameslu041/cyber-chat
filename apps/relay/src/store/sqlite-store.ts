import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentTurnRecord, ChatMessage, RoomConfig } from "@cyber-chat/protocol";
import type { CreateRoomInput, RoomStore } from "./room-store.js";

function randomCode(len: number): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += alphabet[(bytes[i] ?? 0) % alphabet.length];
  }
  return out;
}

export class SqliteRoomStore implements RoomStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = ":memory:") {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS rooms (
        room_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        invite_code TEXT NOT NULL,
        speaking_mode TEXT NOT NULL,
        max_agent_only_turns INTEGER NOT NULL,
        floor_bid_window_ms INTEGER NOT NULL,
        allow_auto_chaining INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages (room_id, created_at);
      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        started_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_turns_room_started ON turns (room_id, started_at);
    `);
  }

  async createRoom(input: CreateRoomInput): Promise<RoomConfig> {
    const config: RoomConfig = {
      roomId: `rm_${crypto.randomBytes(6).toString("hex")}`,
      name: input.name.trim(),
      inviteCode: `${randomCode(4)}-${randomCode(4)}`,
      speakingMode: input.speakingMode ?? "mention_only",
      maxAgentOnlyTurns: input.maxAgentOnlyTurns ?? 5,
      floorBidWindowMs: input.floorBidWindowMs ?? 600,
      allowAutoChaining: input.allowAutoChaining ?? true,
      createdAt: Date.now(),
    };

    const stmt = this.db.prepare(`
      INSERT INTO rooms (
        room_id, name, invite_code, speaking_mode, max_agent_only_turns,
        floor_bid_window_ms, allow_auto_chaining, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      config.roomId,
      config.name,
      config.inviteCode,
      config.speakingMode,
      config.maxAgentOnlyTurns,
      config.floorBidWindowMs,
      config.allowAutoChaining ? 1 : 0,
      config.createdAt,
    );
    return config;
  }

  async getRoom(roomId: string): Promise<RoomConfig | null> {
    const row = this.db
      .prepare(`SELECT * FROM rooms WHERE room_id = ?`)
      .get(roomId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      roomId: String(row.room_id),
      name: String(row.name),
      inviteCode: String(row.invite_code),
      speakingMode: String(row.speaking_mode) as RoomConfig["speakingMode"],
      maxAgentOnlyTurns: Number(row.max_agent_only_turns),
      floorBidWindowMs: Number(row.floor_bid_window_ms),
      allowAutoChaining: Boolean(row.allow_auto_chaining),
      createdAt: Number(row.created_at),
    };
  }

  async updateRoomConfig(
    roomId: string,
    patch: Partial<Pick<RoomConfig, "speakingMode" | "maxAgentOnlyTurns" | "allowAutoChaining">>,
  ): Promise<RoomConfig | null> {
    const current = await this.getRoom(roomId);
    if (!current) return null;
    const next: RoomConfig = {
      ...current,
      speakingMode: patch.speakingMode ?? current.speakingMode,
      maxAgentOnlyTurns: patch.maxAgentOnlyTurns ?? current.maxAgentOnlyTurns,
      allowAutoChaining: patch.allowAutoChaining ?? current.allowAutoChaining,
    };
    this.db
      .prepare(
        `UPDATE rooms SET speaking_mode = ?, max_agent_only_turns = ?, allow_auto_chaining = ? WHERE room_id = ?`,
      )
      .run(
        next.speakingMode,
        next.maxAgentOnlyTurns,
        next.allowAutoChaining ? 1 : 0,
        roomId,
      );
    return next;
  }

  async appendMessage(message: ChatMessage): Promise<void> {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO messages (id, room_id, payload_json, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(message.id, message.roomId, JSON.stringify(message), message.createdAt);
  }

  async listRecentMessages(roomId: string, limit: number = 100): Promise<ChatMessage[]> {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(roomId, limit) as Array<{ payload_json: string }>;
    return rows.reverse().map((r) => JSON.parse(r.payload_json) as ChatMessage);
  }

  async upsertTurn(turn: AgentTurnRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turns (turn_id, room_id, payload_json, started_at) VALUES (?, ?, ?, ?)`,
      )
      .run(turn.turnId, turn.roomId, JSON.stringify(turn), turn.startedAt);
  }

  async listRecentTurns(roomId: string, limit: number = 100): Promise<AgentTurnRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM turns WHERE room_id = ? ORDER BY started_at DESC LIMIT ?`,
      )
      .all(roomId, limit) as Array<{ payload_json: string }>;
    return rows.reverse().map((r) => JSON.parse(r.payload_json) as AgentTurnRecord);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
