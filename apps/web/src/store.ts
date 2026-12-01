import { create } from "zustand";
import type {
  DaemonToUiMessage,
  DetectedCli,
  DirectoryEntry,
  LocalApprovalRequest,
  LocalMountedAgent,
  PrivateDmMessage,
  PrivateEscalationRequest,
  RecentRoomEntry,
  RelayToDaemonMessage,
  RoomSnapshot,
  SavedAgentPreset,
  TurnActivityStep,
  UiToDaemonMessage,
} from "@cyber-chat/protocol";

export interface DirListingResult {
  currentPath: string;
  parentPath: string | null;
  isGitRepo: boolean;
  suggestedRepoName: string;
  entries: DirectoryEntry[];
  error?: string;
}

export interface DirPickResult {
  canceled: boolean;
  selectedPath?: string;
  suggestedRepoName?: string;
  isGitRepo?: boolean;
  error?: string;
}

export interface ToastItem {
  id: string;
  level: "info" | "success" | "warning" | "error";
  message: string;
}

export interface GroupDraftState {
  text: string;
  sourceDmAgentId?: string;
  sourceDmAgentHandle?: string;
}

export interface RedactionPreviewResult {
  redactedText: string;
  redactedCount: number;
  categories: string[];
  mentions: string[];
}

export interface DmSummarizeResult {
  ok: boolean;
  summaryText?: string;
  error?: string;
}

export type ActiveChannel =
  | { kind: "room" }
  | { kind: "dm"; agentId: string };

function keepRecentRecord<T>(
  record: Record<string, T>,
  key: string,
  value: T,
  maxEntries: number = 20,
): Record<string, T> {
  const next = { ...record, [key]: value };
  const keys = Object.keys(next);
  if (keys.length > maxEntries) {
    for (const oldKey of keys.slice(0, keys.length - maxEntries)) {
      delete next[oldKey];
    }
  }
  return next;
}

interface CyberChatState {
  daemonConnected: boolean;
  daemonError: string | null;
  memberId: string;
  publicKeyB64: string;
  displayName: string;
  defaultRelayUrl: string;
  relayUrl: string | null;
  relayStatus: "disconnected" | "connecting" | "connected" | "error";
  relayLatencyMs: number | null;
  relayReconnectAttempt: number;
  relayError: string | null;
  detectedClis: DetectedCli[];
  room: RoomSnapshot | null;
  mountedAgents: LocalMountedAgent[];
  pendingApprovals: LocalApprovalRequest[];
  pendingEscalations: PrivateEscalationRequest[];
  savedPresets: SavedAgentPreset[];
  recentRooms: RecentRoomEntry[];
  dirListings: Record<string, DirListingResult>;
  dirPicks: Record<string, DirPickResult>;
  dmMessagesByAgent: Record<string, PrivateDmMessage[]>;
  dmStreamingByAgent: Record<string, { messageId: string; text: string; steps: TurnActivityStep[] } | null>;
  groupDraft: GroupDraftState | null;
  redactionPreviews: Record<string, RedactionPreviewResult>;
  dmSummaries: Record<string, DmSummarizeResult>;
  activeChannel: ActiveChannel;
  toasts: ToastItem[];
  controlNotices: Array<{ id: string; text: string; accepted: boolean; ts: number }>;

  connectDaemon: () => void;
  send: (msg: UiToDaemonMessage) => void;
  setActiveChannel: (channel: ActiveChannel) => void;
  setGroupDraft: (draft: GroupDraftState | null) => void;
  pushToast: (level: ToastItem["level"], message: string) => void;
  dismissToast: (id: string) => void;
}

let socket: WebSocket | null = null;
let reconnectTimer: number | null = null;

function applyRelayEvent(room: RoomSnapshot | null, event: RelayToDaemonMessage): RoomSnapshot | null {
  if (event.type === "room.snapshot") {
    return event.snapshot;
  }
  if (!room) return null;

  switch (event.type) {
    case "room.config.updated":
      return { ...room, config: event.config };
    case "room.circuit.changed":
      return {
        ...room,
        circuitState: event.circuitState,
        consecutiveAgentTurns: event.consecutiveAgentTurns,
      };
    case "member.joined":
      return {
        ...room,
        members: [...room.members.filter((m) => m.memberId !== event.member.memberId), event.member],
      };
    case "member.left":
      return {
        ...room,
        members: room.members.filter((m) => m.memberId !== event.memberId),
      };
    case "agent.registered":
      return {
        ...room,
        agents: [...room.agents.filter((a) => a.agentId !== event.agent.agentId), event.agent],
      };
    case "agent.updated":
      return {
        ...room,
        agents: room.agents.map((a) => (a.agentId === event.agent.agentId ? event.agent : a)),
        turns: room.turns.map((t) =>
          t.agentId === event.agent.agentId && t.status === "running"
            ? {
                ...t,
                vendor: event.agent.vendor,
                model: event.agent.model,
                reasoningEffort: event.agent.reasoningEffort,
              }
            : t,
        ),
      };
    case "agent.unregistered":
      return {
        ...room,
        agents: room.agents.filter((a) => a.agentId !== event.agentId),
      };
    case "agent.status":
      return {
        ...room,
        agents: room.agents.map((a) =>
          a.agentId === event.agentId
            ? { ...a, status: event.status, statusDetail: event.statusDetail }
            : a,
        ),
      };
    case "chat.message":
      return {
        ...room,
        messages: [...room.messages, event.message].slice(-250),
      };
    case "floor.granted":
      return {
        ...room,
        activeFloor: event.floor,
        consecutiveAgentTurns: event.consecutiveAgentTurns,
        queuedAgentIds: room.queuedAgentIds.filter((id) => id !== event.floor.agentId),
      };
    case "floor.queued":
      return { ...room, queuedAgentIds: event.queuedAgentIds };
    case "floor.released":
      return {
        ...room,
        activeFloor: room.activeFloor?.turnId === event.turnId ? null : room.activeFloor,
        queuedAgentIds: event.queuedAgentIds,
      };
    case "agent.turn.start":
      return {
        ...room,
        turns: [
          ...room.turns,
          {
            turnId: event.turnId,
            roomId: event.roomId,
            agentId: event.agentId,
            agentHandle: event.agentHandle,
            ownerMemberId: event.ownerMemberId,
            provider: event.provider,
            vendor: event.vendor,
            model: event.model,
            reasoningEffort: event.reasoningEffort,
            repoName: event.repoName,
            triggeredByMessageId: event.triggeredByMessageId,
            triggerKind: event.triggerKind,
            status: "running" as const,
            steps: [],
            text: "",
            mentions: [],
            redactedCount: 0,
            startedAt: event.startedAt,
          },
        ].slice(-250),
      };
    case "agent.turn.activity":
      return {
        ...room,
        turns: room.turns.map((t) => {
          if (t.turnId !== event.turnId) return t;
          const idx = t.steps.findIndex((s) => s.stepId === event.step.stepId);
          const steps = [...t.steps];
          if (idx >= 0) steps[idx] = event.step;
          else steps.push(event.step);
          return { ...t, steps };
        }),
      };
    case "agent.turn.delta":
      return {
        ...room,
        turns: room.turns.map((t) =>
          t.turnId === event.turnId
            ? {
                ...t,
                text: t.text + event.textDelta,
                redactedCount: t.redactedCount + event.redactedCount,
              }
            : t,
        ),
      };
    case "agent.turn.end":
      return {
        ...room,
        turns: room.turns.map((t) =>
          t.turnId === event.turnId
            ? {
                ...t,
                status: event.status,
                text: event.finalText,
                mentions: event.mentions,
                redactedCount: event.totalRedactedCount,
                endedAt: event.endedAt,
                durationMs: event.durationMs,
                controlNote: event.controlNote,
              }
            : t,
        ),
      };
    default:
      return room;
  }
}

export const useCyberChatStore = create<CyberChatState>((set, get) => ({
  daemonConnected: false,
  daemonError: null,
  memberId: "",
  publicKeyB64: "",
  displayName: "Developer",
  defaultRelayUrl: "http://127.0.0.1:8787",
  relayUrl: null,
  relayStatus: "disconnected",
  relayLatencyMs: null,
  relayReconnectAttempt: 0,
  relayError: null,
  detectedClis: [],
  room: null,
  mountedAgents: [],
  pendingApprovals: [],
  pendingEscalations: [],
  savedPresets: [],
  recentRooms: [],
  dirListings: {},
  dirPicks: {},
  dmMessagesByAgent: {},
  dmStreamingByAgent: {},
  groupDraft: null,
  redactionPreviews: {},
  dmSummaries: {},
  activeChannel: { kind: "room" },
  toasts: [],
  controlNotices: [],

  connectDaemon: () => {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const token = params.get("token") ?? sessionStorage.getItem("cyber_chat_token") ?? "";
    if (token) {
      sessionStorage.setItem("cyber_chat_token", token);
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/local?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(wsUrl);
    socket = ws;

    ws.onopen = () => {
      set({ daemonConnected: true, daemonError: null });
    };

    ws.onmessage = (evt) => {
      const msg = JSON.parse(String(evt.data)) as DaemonToUiMessage;
      switch (msg.type) {
        case "local.state.snapshot":
          set({
            memberId: msg.memberId,
            publicKeyB64: msg.publicKeyB64,
            displayName: msg.displayName,
            defaultRelayUrl: msg.defaultRelayUrl,
            relayUrl: msg.relayUrl,
            relayStatus: msg.relayStatus,
            relayLatencyMs: msg.relayLatencyMs ?? null,
            relayReconnectAttempt: msg.relayReconnectAttempt ?? 0,
            relayError: msg.relayError ?? null,
            detectedClis: msg.detectedClis,
            room: msg.room,
            mountedAgents: msg.mountedAgents,
            pendingApprovals: msg.pendingApprovals,
            pendingEscalations: msg.pendingEscalations,
            savedPresets: msg.savedPresets ?? [],
            recentRooms: msg.recentRooms ?? [],
          });
          break;
        case "local.relay.status":
          set({
            relayStatus: msg.relayStatus,
            relayUrl: msg.relayUrl,
            relayLatencyMs:
              msg.relayLatencyMs !== undefined ? msg.relayLatencyMs : null,
            relayReconnectAttempt: msg.relayReconnectAttempt ?? 0,
            relayError: msg.error ?? null,
          });
          break;
        case "local.relay.event": {
          const ev = msg.event;
          set((s) => ({ room: applyRelayEvent(s.room, ev) }));
          if (ev.type === "agent.control.result") {
            const toastMsg = ev.accepted
              ? ev.reason ?? `${ev.actorDisplayName} ${ev.kind}ed @${ev.targetAgentHandle}`
              : `Denied: ${ev.reason ?? "ACL restricted"}`;
            const id = `ctl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            set((s) => ({
              controlNotices: [
                ...s.controlNotices.slice(-20),
                { id, text: toastMsg, accepted: ev.accepted, ts: Date.now() },
              ],
              toasts: [
                ...s.toasts.slice(-4),
                { id, level: ev.accepted ? "info" : "warning", message: toastMsg },
              ],
            }));
            window.setTimeout(() => {
              get().dismissToast(id);
            }, 4500);
          }
          break;
        }
        case "local.agents.updated":
          set((s) => {
            const mountedIds = new Set(msg.mountedAgents.map((a) => a.agentId));
            const nextStreaming: typeof s.dmStreamingByAgent = {};
            for (const [agId, val] of Object.entries(s.dmStreamingByAgent)) {
              if (mountedIds.has(agId)) nextStreaming[agId] = val;
            }
            return {
              mountedAgents: msg.mountedAgents,
              dmStreamingByAgent: nextStreaming,
            };
          });
          break;
        case "local.approval.request":
          set((s) => ({
            pendingApprovals: [...s.pendingApprovals, msg.request],
          }));
          break;
        case "local.approval.resolved":
          set((s) => ({
            pendingApprovals: s.pendingApprovals.filter((a) => a.approvalId !== msg.approvalId),
          }));
          break;
        case "local.dm.history":
          set((s) => ({
            dmMessagesByAgent: {
              ...s.dmMessagesByAgent,
              [msg.agentId]: msg.messages,
            },
          }));
          break;
        case "local.dm.message":
          set((s) => {
            const list = s.dmMessagesByAgent[msg.message.agentId] ?? [];
            return {
              dmMessagesByAgent: {
                ...s.dmMessagesByAgent,
                [msg.message.agentId]: [...list, msg.message],
              },
            };
          });
          break;
        case "local.dm.turn.start":
          set((s) => ({
            dmStreamingByAgent: {
              ...s.dmStreamingByAgent,
              [msg.agentId]: { messageId: msg.messageId, text: "", steps: [] },
            },
          }));
          break;
        case "local.dm.activity":
          set((s) => {
            const prev = s.dmStreamingByAgent[msg.agentId];
            const prevSteps = prev?.messageId === msg.messageId ? prev.steps : [];
            const idx = prevSteps.findIndex((st) => st.stepId === msg.step.stepId);
            const steps = [...prevSteps];
            if (idx >= 0) steps[idx] = msg.step;
            else steps.push(msg.step);
            return {
              dmStreamingByAgent: {
                ...s.dmStreamingByAgent,
                [msg.agentId]: {
                  messageId: msg.messageId,
                  text: prev?.messageId === msg.messageId ? prev.text : "",
                  steps,
                },
              },
            };
          });
          break;
        case "local.dm.delta":
          set((s) => {
            const prev = s.dmStreamingByAgent[msg.agentId];
            return {
              dmStreamingByAgent: {
                ...s.dmStreamingByAgent,
                [msg.agentId]: {
                  messageId: msg.messageId,
                  text: (prev?.messageId === msg.messageId ? prev.text : "") + msg.textDelta,
                  steps: prev?.messageId === msg.messageId ? prev.steps : [],
                },
              },
            };
          });
          break;
        case "local.dm.turn.end":
          set((s) => {
            const list = s.dmMessagesByAgent[msg.agentId] ?? [];
            const nextMsg: PrivateDmMessage = {
              id: msg.messageId,
              agentId: msg.agentId,
              role: "agent",
              text: msg.finalText,
              steps: msg.steps,
              status: msg.status,
              createdAt: Date.now(),
            };
            return {
              dmStreamingByAgent: { ...s.dmStreamingByAgent, [msg.agentId]: null },
              dmMessagesByAgent: {
                ...s.dmMessagesByAgent,
                [msg.agentId]: [...list, nextMsg],
              },
            };
          });
          break;
        case "local.redaction.preview.result":
          set((s) => ({
            redactionPreviews: keepRecentRecord(s.redactionPreviews, msg.requestId, {
              redactedText: msg.redactedText,
              redactedCount: msg.redactedCount,
              categories: msg.categories,
              mentions: msg.mentions,
            }),
          }));
          break;
        case "local.dm.summarize.result":
          set((s) => ({
            dmSummaries: keepRecentRecord(s.dmSummaries, msg.requestId, {
              ok: msg.ok,
              summaryText: msg.summaryText,
              error: msg.error,
            }),
          }));
          break;
        case "local.presets.updated":
          set({ savedPresets: msg.savedPresets });
          break;
        case "local.recent_rooms.updated":
          set({ recentRooms: msg.recentRooms });
          break;
        case "local.fs.list_dirs.result":
          set((s) => ({
            dirListings: keepRecentRecord(s.dirListings, msg.requestId, {
              currentPath: msg.currentPath,
              parentPath: msg.parentPath,
              isGitRepo: msg.isGitRepo,
              suggestedRepoName: msg.suggestedRepoName,
              entries: msg.entries,
              error: msg.error,
            }),
          }));
          break;
        case "local.fs.pick_dir.result":
          set((s) => ({
            dirPicks: keepRecentRecord(s.dirPicks, msg.requestId, {
              canceled: msg.canceled,
              selectedPath: msg.selectedPath,
              suggestedRepoName: msg.suggestedRepoName,
              isGitRepo: msg.isGitRepo,
              error: msg.error,
            }),
          }));
          break;
        case "local.dm.escalation.request": {
          const ch = get().activeChannel;
          const viewingTargetDm = ch.kind === "dm" && ch.agentId === msg.request.agentId;
          set((s) => ({
            pendingEscalations: [...s.pendingEscalations, msg.request],
            toasts: viewingTargetDm
              ? s.toasts
              : [
                  ...s.toasts.slice(-4),
                  {
                    id: msg.request.escalationId,
                    level: "warning",
                    message: `@${msg.request.agentHandle} needs your private confirmation in DM`,
                  },
                ],
          }));
          if (!viewingTargetDm) {
            const toastId = msg.request.escalationId;
            window.setTimeout(() => {
              get().dismissToast(toastId);
            }, 5000);
          }
          break;
        }
        case "local.dm.escalation.resolved":
          set((s) => ({
            pendingEscalations: s.pendingEscalations.filter(
              (e) => e.escalationId !== msg.escalationId,
            ),
            toasts: s.toasts.filter((t) => t.id !== msg.escalationId),
          }));
          break;
        case "local.toast": {
          const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          set((s) => ({
            toasts: [...s.toasts.slice(-4), { id, level: msg.level, message: msg.message }],
          }));
          window.setTimeout(() => {
            get().dismissToast(id);
          }, 4500);
          break;
        }
      }
    };

    ws.onclose = (ev) => {
      set({
        daemonConnected: false,
        daemonError:
          ev.code === 4001
            ? "Invalid daemon session token. Open the URL printed by `cyber-chat` CLI."
            : "Disconnected from local Cyber-Chat daemon. Reconnecting...",
      });
      if (ev.code !== 4001 && !reconnectTimer) {
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          get().connectDaemon();
        }, 1500);
      }
    };
  },

  send: (msg) => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(msg));
    }
  },

  setActiveChannel: (channel) => {
    set({ activeChannel: channel });
    if (channel.kind === "dm") {
      get().send({ type: "local.dm.history.request", agentId: channel.agentId });
    }
  },

  setGroupDraft: (draft) => {
    set({ groupDraft: draft });
  },

  pushToast: (level, message) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    set((s) => ({
      toasts: [...s.toasts.slice(-4), { id, level, message }],
    }));
    window.setTimeout(() => {
      get().dismissToast(id);
    }, 4500);
  },

  dismissToast: (id) => {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
}));
