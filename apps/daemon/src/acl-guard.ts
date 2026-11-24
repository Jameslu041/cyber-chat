import type { LocalMountedAgent, SignedControlEnvelope } from "@cyber-chat/protocol";
import { NonceCache, verifyControlEnvelope } from "@cyber-chat/core";

export interface AclCheckResult {
  allowed: boolean;
  reason?: string;
}

export class LocalAclGuard {
  private readonly nonceCache = new NonceCache();
  private readonly memberPublicKeys = new Map<string, string>();

  setMemberPublicKey(memberId: string, publicKeyB64: string): void {
    this.memberPublicKeys.set(memberId, publicKeyB64);
  }

  clearMembers(): void {
    this.memberPublicKeys.clear();
  }

  verifyAndAuthorize(
    envelope: SignedControlEnvelope,
    agent: LocalMountedAgent,
    ownerMemberId: string,
    nowMs: number = Date.now(),
  ): AclCheckResult {
    const actorPublicKey = this.memberPublicKeys.get(envelope.actorMemberId);
    if (!actorPublicKey) {
      return {
        allowed: false,
        reason: `Unknown actor ${envelope.actorMemberId} (public key not registered in room)`,
      };
    }

    const sigCheck = verifyControlEnvelope(envelope, actorPublicKey, this.nonceCache, nowMs);
    if (!sigCheck.ok) {
      return { allowed: false, reason: sigCheck.reason ?? "Signature verification failed" };
    }

    // Owner is always permitted to interrupt or steer their own local agent
    if (envelope.actorMemberId === ownerMemberId) {
      return { allowed: true };
    }

    switch (agent.interruptPolicy) {
      case "owner_only":
        return {
          allowed: false,
          reason: `@${agent.handle} only allows its owner to interrupt/steer`,
        };
      case "allowlist":
        if (agent.interruptAllowlist.includes(envelope.actorMemberId)) {
          return { allowed: true };
        }
        return {
          allowed: false,
          reason: `You are not in @${agent.handle}'s interrupt allowlist`,
        };
      case "room":
        return { allowed: true };
    }
  }
}
