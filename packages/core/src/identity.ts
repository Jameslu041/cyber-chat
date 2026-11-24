import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type {
  AuthChallengeProof,
  SignedControlEnvelope,
  SignedControlEnvelopeBody,
} from "@cyber-chat/protocol";

export interface LocalIdentity {
  memberId: string;
  publicKeyB64: string;
  privateKeyB64: string;
  createdAt: number;
}

export function deriveMemberId(publicKeyDer: Buffer): string {
  const hash = crypto.createHash("sha256").update(publicKeyDer).digest("hex");
  return `mem_${hash.slice(0, 16)}`;
}

export function generateIdentity(): LocalIdentity {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const privDer = privateKey.export({ type: "pkcs8", format: "der" });
  return {
    memberId: deriveMemberId(pubDer),
    publicKeyB64: pubDer.toString("base64"),
    privateKeyB64: privDer.toString("base64"),
    createdAt: Date.now(),
  };
}

export function defaultIdentityPath(): string {
  return path.join(os.homedir(), ".cyber-chat", "identity.json");
}

export function loadOrCreateIdentity(filePath: string = defaultIdentityPath()): LocalIdentity {
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as LocalIdentity;
    if (parsed.memberId && parsed.publicKeyB64 && parsed.privateKeyB64) {
      return parsed;
    }
  }
  const identity = generateIdentity();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(identity, null, 2), { mode: 0o600 });
  return identity;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`).join(",")}}`;
}

export function signPayload(privateKeyB64: string, payload: unknown): string {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.from(privateKeyB64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const data = Buffer.from(canonicalizeJson(payload), "utf8");
  return crypto.sign(null, data, privateKey).toString("base64");
}

export function verifyPayloadSignature(
  publicKeyB64: string,
  payload: unknown,
  signatureB64: string,
): boolean {
  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(publicKeyB64, "base64"),
      format: "der",
      type: "spki",
    });
    const data = Buffer.from(canonicalizeJson(payload), "utf8");
    const sig = Buffer.from(signatureB64, "base64");
    return crypto.verify(null, data, publicKey, sig);
  } catch {
    return false;
  }
}

export function signAuthChallenge(
  identity: LocalIdentity,
  challenge: string,
  displayName: string,
): AuthChallengeProof {
  const payload = {
    challenge,
    memberId: identity.memberId,
    displayName,
    publicKeyB64: identity.publicKeyB64,
  };
  const signatureB64 = signPayload(identity.privateKeyB64, payload);
  return {
    ...payload,
    signatureB64,
  };
}

export function verifyAuthChallenge(proof: AuthChallengeProof, expectedChallenge: string): boolean {
  if (proof.challenge !== expectedChallenge) return false;
  const pubDer = Buffer.from(proof.publicKeyB64, "base64");
  if (deriveMemberId(pubDer) !== proof.memberId) return false;
  const { signatureB64, ...payload } = proof;
  return verifyPayloadSignature(proof.publicKeyB64, payload, signatureB64);
}

export class NonceCache {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs: number = 120_000,
    private readonly maxSize: number = 10_000,
  ) {}

  consume(nonce: string, nowMs: number = Date.now()): boolean {
    this.prune(nowMs);
    if (this.seen.has(nonce)) {
      return false;
    }
    this.seen.set(nonce, nowMs + this.ttlMs);
    if (this.seen.size > this.maxSize) {
      const oldest = this.seen.keys().next().value;
      if (oldest) this.seen.delete(oldest);
    }
    return true;
  }

  private prune(nowMs: number): void {
    for (const [key, exp] of this.seen) {
      if (exp <= nowMs) {
        this.seen.delete(key);
      }
    }
  }
}

export function createNonce(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function signControlEnvelope(
  identity: LocalIdentity,
  body: Omit<SignedControlEnvelopeBody, "actorMemberId" | "nonce" | "timestampMs" | "id"> & {
    id?: string;
    nonce?: string;
    timestampMs?: number;
  },
): SignedControlEnvelope {
  const fullBody: SignedControlEnvelopeBody = {
    id: body.id ?? crypto.randomUUID(),
    roomId: body.roomId,
    actorMemberId: identity.memberId,
    actorDisplayName: body.actorDisplayName,
    timestampMs: body.timestampMs ?? Date.now(),
    nonce: body.nonce ?? createNonce(),
    payload: body.payload,
  };
  const signatureB64 = signPayload(identity.privateKeyB64, fullBody);
  return {
    ...fullBody,
    signatureB64,
  };
}

export interface ControlVerificationResult {
  ok: boolean;
  reason?: string;
}

export function verifyControlEnvelope(
  envelope: SignedControlEnvelope,
  expectedPublicKeyB64: string,
  nonceCache: NonceCache,
  nowMs: number = Date.now(),
  maxSkewMs: number = 60_000,
): ControlVerificationResult {
  const pubDer = Buffer.from(expectedPublicKeyB64, "base64");
  if (deriveMemberId(pubDer) !== envelope.actorMemberId) {
    return { ok: false, reason: "Actor memberId does not match registered public key" };
  }
  if (Math.abs(nowMs - envelope.timestampMs) > maxSkewMs) {
    return { ok: false, reason: "Control envelope timestamp outside allowed skew window" };
  }
  const { signatureB64, ...body } = envelope;
  const sigValid = verifyPayloadSignature(expectedPublicKeyB64, body, signatureB64);
  if (!sigValid) {
    return { ok: false, reason: "Invalid Ed25519 signature" };
  }
  if (!nonceCache.consume(`${envelope.actorMemberId}:${envelope.nonce}`, nowMs)) {
    return { ok: false, reason: "Replay detected (duplicate nonce)" };
  }
  return { ok: true };
}
