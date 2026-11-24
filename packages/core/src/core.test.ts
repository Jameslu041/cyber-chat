import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NonceCache,
  RuleTriageGate,
  SecretRedactor,
  extractMentions,
  generateIdentity,
  loadEnvSecretsFromWorkspace,
  loadOrCreateIdentity,
  signAuthChallenge,
  signControlEnvelope,
  verifyAuthChallenge,
  verifyControlEnvelope,
} from "./index.js";

describe("Ed25519 identity & zero-trust control verification", () => {
  it("generates persistent identity and verifies challenge proofs", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyber-chat-id-"));
    const idPath = path.join(tmpDir, "identity.json");
    const first = loadOrCreateIdentity(idPath);
    const second = loadOrCreateIdentity(idPath);
    expect(second.memberId).toBe(first.memberId);
    expect(second.publicKeyB64).toBe(first.publicKeyB64);

    const proof = signAuthChallenge(first, "challenge_1234567890abcdef", "Alice");
    expect(verifyAuthChallenge(proof, "challenge_1234567890abcdef")).toBe(true);
    expect(verifyAuthChallenge(proof, "wrong_challenge_1234567890")).toBe(false);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("verifies signed control envelopes and blocks tampering & replay", () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const nonceCache = new NonceCache();

    const env = signControlEnvelope(bob, {
      roomId: "room_test",
      actorDisplayName: "Bob",
      payload: {
        kind: "steer",
        targetAgentId: "agent_alice_be",
        instruction: "Skip Redis, check JWT middleware",
      },
    });

    // Valid signature passes once
    expect(verifyControlEnvelope(env, bob.publicKeyB64, nonceCache)).toEqual({ ok: true });

    // Replay with same nonce is rejected
    const replay = verifyControlEnvelope(env, bob.publicKeyB64, nonceCache);
    expect(replay.ok).toBe(false);
    expect(replay.reason).toContain("Replay");

    // Tampered instruction fails signature check
    const env2 = signControlEnvelope(bob, {
      roomId: "room_test",
      actorDisplayName: "Bob",
      payload: { kind: "interrupt", targetAgentId: "agent_alice_be", reason: "wrong path" },
    });
    const tampered = {
      ...env2,
      payload: { ...env2.payload, targetAgentId: "agent_other" },
    };
    expect(verifyControlEnvelope(tampered, bob.publicKeyB64, nonceCache).ok).toBe(false);

    // Wrong public key (impersonation) fails
    expect(verifyControlEnvelope(env2, alice.publicKeyB64, nonceCache).ok).toBe(false);
  });
});

describe("SecretRedactor", () => {
  it("redacts standard token families and workspace .env values", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyber-chat-env-"));
    fs.writeFileSync(
      path.join(tmpDir, ".env"),
      [
        "# comment",
        "PORT=3000",
        "DEBUG=true",
        "INTERNAL_SIGNING_SECRET=super_custom_secret_value_998877",
        "PUBLIC_URL=https://example.com",
      ].join("\n"),
    );

    const envSecrets = loadEnvSecretsFromWorkspace(tmpDir);
    expect(envSecrets).toContain("super_custom_secret_value_998877");
    expect(envSecrets).not.toContain("https://example.com");

    const redactor = new SecretRedactor({ exactSecrets: envSecrets });
    const sample = [
      "OpenAI: sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "Anthropic: sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "GitHub: ghp_1234567890abcdefghij1234567890",
      "DB: postgres://admin:s3cr3tpass@db.internal:5432/prod",
      "Custom: super_custom_secret_value_998877",
      "Header: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef1234567890",
    ].join("\n");

    const res = redactor.redact(sample);
    expect(res.count).toBeGreaterThanOrEqual(6);
    expect(res.text).not.toContain("sk-proj-");
    expect(res.text).not.toContain("sk-ant-");
    expect(res.text).not.toContain("ghp_");
    expect(res.text).not.toContain("s3cr3tpass");
    expect(res.text).not.toContain("super_custom_secret_value_998877");
    expect(res.text).toContain("[REDACTED:env_secret]");
    expect(res.text).toContain("postgres://[REDACTED:credentials]@db.internal:5432/prod");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe("Mentions & TriageGate", () => {
  it("extracts @mentions without grabbing email addresses", () => {
    const mentions = extractMentions(
      "Hey @Alice-BE and @Bob_FE, check user@example.com for @Alice-BE!",
    );
    expect(mentions).toEqual(["Alice-BE", "Bob_FE"]);
  });

  it("scores domain relevance accurately in RuleTriageGate", async () => {
    const gate = new RuleTriageGate();
    const agent = {
      handle: "Alice-BE",
      repoName: "billing-api",
      repoSummary: "Stripe checkout, VAT tax calculation, webhook handler",
      keywords: ["invoice", "stripe", "checkout"],
    };

    const hit = await gate.evaluate({
      agent,
      messageText: "EU users get 500 error on stripe checkout invoice endpoint",
      senderHandleOrName: "Bob",
    });
    expect(hit.shouldSpeak).toBe(true);
    expect(hit.confidence).toBeGreaterThanOrEqual(0.7);

    const miss = await gate.evaluate({
      agent,
      messageText: "The CSS button alignment looks off on mobile Safari",
      senderHandleOrName: "Bob",
    });
    expect(miss.shouldSpeak).toBe(false);
  });
});
