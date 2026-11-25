import type { ChatAttachment } from "@cyber-chat/protocol";

export function getDaemonSessionToken(): string {
  const params = new URLSearchParams(window.location.search);
  return params.get("token") ?? sessionStorage.getItem("cyber_chat_token") ?? "";
}

export function getAttachmentUrl(att: Pick<ChatAttachment, "id" | "scope">): string {
  const token = getDaemonSessionToken();
  const qs = new URLSearchParams({
    scope: att.scope === "dm" ? "dm" : "room",
    ...(token ? { token } : {}),
  });
  return `/api/local/attachments/${encodeURIComponent(att.id)}?${qs.toString()}`;
}

export async function uploadAttachment(
  file: Blob,
  filename: string,
  scope: "room" | "dm",
): Promise<ChatAttachment> {
  const token = getDaemonSessionToken();
  const qs = new URLSearchParams({
    scope,
    ...(token ? { token } : {}),
  });
  const res = await fetch(`/api/local/attachments?${qs.toString()}`, {
    method: "POST",
    headers: {
      "content-type": file.type || "application/octet-stream",
      "x-file-name": encodeURIComponent(filename || "attachment"),
    },
    body: file,
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error ?? `Upload failed (HTTP ${res.status})`);
  }
  const parsed = (await res.json()) as { attachment: ChatAttachment };
  return parsed.attachment;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function shouldAutoCollapsePaste(text: string): boolean {
  if (!text) return false;
  if (text.length >= 1800) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines >= 25) return true;
    }
  }
  return false;
}
