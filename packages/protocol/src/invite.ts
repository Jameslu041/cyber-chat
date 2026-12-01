export interface ParsedInvite {
  relayUrl?: string;
  roomId: string;
  inviteCode: string;
}

const ROOM_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

export function normalizeRelayHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    if (parsed.protocol === "wss:") parsed.protocol = "https:";
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    let cleanPath = parsed.pathname.replace(/\/+$/, "");
    if (cleanPath.endsWith("/ws")) {
      cleanPath = cleanPath.slice(0, -3);
    }
    parsed.pathname = cleanPath || "/";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function encodeInviteLink(params: {
  relayUrl: string;
  roomId: string;
  inviteCode: string;
}): string {
  const normalizedRelay = normalizeRelayHttpUrl(params.relayUrl) ?? params.relayUrl.trim();
  const qs = new URLSearchParams({
    relay: normalizedRelay,
    room: params.roomId.trim(),
    code: params.inviteCode.trim(),
  });
  return `cyberchat://join?${qs.toString()}`;
}

export function formatCliJoinCommand(params: {
  relayUrl: string;
  roomId: string;
  inviteCode: string;
}): string {
  return `npx cyber-chat --join "${encodeInviteLink(params)}"`;
}

function validateInviteParts(
  roomId: string,
  inviteCode: string,
  relayUrl?: string,
): ParsedInvite | null {
  const cleanRoom = roomId.trim();
  const cleanCode = inviteCode.trim();
  if (!ROOM_ID_RE.test(cleanRoom) || cleanCode.length < 6 || cleanCode.length > 64) {
    return null;
  }
  if (relayUrl !== undefined) {
    const normalized = normalizeRelayHttpUrl(relayUrl);
    if (!normalized) return null;
    return { relayUrl: normalized, roomId: cleanRoom, inviteCode: cleanCode };
  }
  return { roomId: cleanRoom, inviteCode: cleanCode };
}

export function parseInviteInput(raw: string): ParsedInvite | null {
  const trimmed = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  if (!trimmed) return null;

  // Extract cyberchat://join?... or http(s)://...?room=...&code=... (including pasted CLI commands)
  const linkMatch = trimmed.match(/((?:cyberchat|https?):\/\/[^\s"'`]+)/i);
  if (linkMatch?.[1]) {
    try {
      const normalizedProto = linkMatch[1].replace(/^cyberchat:\/\//i, "https://");
      const url = new URL(normalizedProto);
      const roomId = url.searchParams.get("room") ?? "";
      const inviteCode = url.searchParams.get("code") ?? "";
      const relayParam = url.searchParams.get("relay") ?? undefined;
      if (roomId && inviteCode) {
        return validateInviteParts(roomId, inviteCode, relayParam);
      }
    } catch {
      // Fall through to token parsing
    }
  }

  // Legacy formats: "rm_xxx:ABCD-EFGH" or "rm_xxx ABCD-EFGH"
  const sep = trimmed.includes(":") ? ":" : /\s+/;
  const parts = trimmed.split(sep).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 2 && parts[0] && parts[1]) {
    return validateInviteParts(parts[0], parts[1]);
  }
  return null;
}
