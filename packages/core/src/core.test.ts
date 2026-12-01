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
import {
  encodeInviteLink,
  formatCliJoinCommand,
  parseInviteInput,
} from "@cyber-chat/protocol";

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

describe("StreamingSecretRedactor & extended rules", () => {
  it("redacts AWS secret keys, Google API keys, npm/gitlab/hf tokens, and scans .env.* variants while excluding templates", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyber-chat-env-ext-"));
    fs.writeFileSync(path.join(tmpDir, ".env.staging"), "STAGING_API_KEY=staging_secret_val_123456\n");
    fs.writeFileSync(path.join(tmpDir, ".env.example"), "EXAMPLE_API_KEY=not_a_real_secret_123456\n");
    fs.writeFileSync(path.join(tmpDir, ".env.template"), "TEMPLATE_KEY=template_placeholder_12345\n");

    const envSecrets = loadEnvSecretsFromWorkspace(tmpDir);
    expect(envSecrets).toContain("staging_secret_val_123456");
    expect(envSecrets).not.toContain("not_a_real_secret_123456");
    expect(envSecrets).not.toContain("template_placeholder_12345");

    const redactor = new SecretRedactor({ exactSecrets: envSecrets });
    const sample = [
      'AWS_SECRET_ACCESS_KEY="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"',
      "google=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGtQe3",
      "npm=npm_1234567890abcdefghijklmnopqrstuvwxyz",
      "gl=glpat-1234567890abcdefghij",
      "hf=hf_1234567890abcdefghij",
      "staging=staging_secret_val_123456",
    ].join("\n");

    const res = redactor.redact(sample);
    expect(res.text).toContain('AWS_SECRET_ACCESS_KEY="[REDACTED:aws_secret_key]"');
    expect(res.text).toContain("google=[REDACTED:google_api_key]");
    expect(res.text).toContain("npm=[REDACTED:npm_token]");
    expect(res.text).toContain("gl=[REDACTED:gitlab_token]");
    expect(res.text).toContain("hf=[REDACTED:hf_token]");
    expect(res.text).toContain("staging=[REDACTED:env_secret]");
    expect(res.count).toBe(6);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("never leaks secrets split across arbitrary streaming chunks", () => {
    const redactor = new SecretRedactor({
      exactSecrets: ["my spaced env secret 999"],
    });
    const stream = redactor.createStream();

    const fullInput = [
      "Checking logs... ",
      "key=sk-proj-mocksecret1234567890abcdef123456 ",
      "auth=Bearer abcdefghijklmnopqrstuvwxyz1234 ",
      "phrase=my spaced env secret 999 ",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAv12345\n-----END RSA PRIVATE KEY-----\n",
      "done!",
    ].join("");

    // Split into small 5-char chunks to force splits mid-token, mid-Bearer, mid-PEM, and mid-env-secret
    const chunks = fullInput.match(/.{1,5}/gs) ?? [];
    const emitted: string[] = [];
    let totalCount = 0;

    for (const chunk of chunks) {
      const res = stream.push(chunk);
      if (res.text) {
        emitted.push(res.text);
        totalCount += res.count;
        expect(res.text).not.toContain("mocksecret");
        expect(res.text).not.toContain("abcdefghijklmnopqrstuvwxyz");
        expect(res.text).not.toContain("spaced env secret");
        expect(res.text).not.toContain("MIIEowIBAAKCAQEAv12345");
      }
    }
    const tail = stream.flush();
    if (tail.text) {
      emitted.push(tail.text);
      totalCount += tail.count;
    }

    const combined = emitted.join("");
    expect(combined).toContain("[REDACTED:openai_key]");
    expect(combined).toContain("Bearer [REDACTED:bearer_token]");
    expect(combined).toContain("[REDACTED:env_secret]");
    expect(combined).toContain("[REDACTED:private_key]");
    expect(combined).toContain("done!");
    expect(combined).not.toContain("sk-proj-");
    expect(combined).not.toContain("MIIEowIBAAKCAQEAv12345");
    expect(totalCount).toBe(4);
  });

  it("streams Chinese text immediately without stalling while still redacting secrets", () => {
    const redactor = new SecretRedactor();
    const stream = redactor.createStream();

    const c1 = stream.push("排查结论：问题");
    expect(c1.text).toBe("排查结论：问题");

    const c2 = stream.push("在配置里 sk-proj-split");
    expect(c2.text).toBe("在配置里 ");
    expect(c2.text).not.toContain("sk-proj");

    const c3 = stream.push("1234567890abcdef123456。");
    expect(c3.text).toBe("[REDACTED:openai_key]。");

    const tail = stream.flush();
    expect(tail.text).toBe("");
  });
});

describe("Invite Link & CLI Command Codec", () => {
  it("encodes, formats, and parses cyberchat:// links, CLI commands, and legacy tokens", () => {
    const link = encodeInviteLink({
      relayUrl: "wss://relay.example.com/team/ws/",
      roomId: "rm_abc123def",
      inviteCode: "ABCD-EFGH",
    });
    expect(link).toBe(
      "cyberchat://join?relay=https%3A%2F%2Frelay.example.com%2Fteam&room=rm_abc123def&code=ABCD-EFGH",
    );
    expect(parseInviteInput(link)).toEqual({
      relayUrl: "https://relay.example.com/team",
      roomId: "rm_abc123def",
      inviteCode: "ABCD-EFGH",
    });

    const cliCmd = formatCliJoinCommand({
      relayUrl: "https://relay.example.com",
      roomId: "rm_abc123def",
      inviteCode: "ABCD-EFGH",
    });
    expect(cliCmd).toContain("npx cyber-chat --join");
    expect(parseInviteInput(cliCmd)).toEqual({
      relayUrl: "https://relay.example.com",
      roomId: "rm_abc123def",
      inviteCode: "ABCD-EFGH",
    });

    expect(parseInviteInput("rm_legacy12:WXYZ-1234")).toEqual({
      roomId: "rm_legacy12",
      inviteCode: "WXYZ-1234",
    });
    expect(parseInviteInput("rm_legacy12 WXYZ-1234")).toEqual({
      roomId: "rm_legacy12",
      inviteCode: "WXYZ-1234",
    });
    expect(parseInviteInput("bad")).toBeNull();
    expect(parseInviteInput("cyberchat://join?relay=ftp://bad&room=rm_1234&code=ABCDEF")).toBeNull();
  });
});
