import type {
  AgentTurnRecord,
  ChatMessage,
  RoomConfig,
  SpeakingMode,
} from "@cyber-chat/protocol";

export interface CreateRoomInput {
  name: string;
  speakingMode?: SpeakingMode;
  maxAgentOnlyTurns?: number;
  floorBidWindowMs?: number;
  allowAutoChaining?: boolean;
}

export interface RoomStore {
  createRoom(input: CreateRoomInput): Promise<RoomConfig>;
  getRoom(roomId: string): Promise<RoomConfig | null>;
  updateRoomConfig(
    roomId: string,
    patch: Partial<Pick<RoomConfig, "speakingMode" | "maxAgentOnlyTurns" | "allowAutoChaining">>,
  ): Promise<RoomConfig | null>;
  appendMessage(message: ChatMessage): Promise<void>;
  listRecentMessages(roomId: string, limit?: number): Promise<ChatMessage[]>;
  upsertTurn(turn: AgentTurnRecord): Promise<void>;
  listRecentTurns(roomId: string, limit?: number): Promise<AgentTurnRecord[]>;
  close(): Promise<void>;
}
