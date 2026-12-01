import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  type ChatAttachment,
  type DaemonToRelayMessage,
  type RelayToDaemonMessage,
  type RoomConfig,
} from "@cyber-chat/protocol";
import { generateIdentity, signAuthChallenge, signControlEnvelope } from "@cyber-chat/core";
import { RelayAttachmentStore } from "./attachment-store.js";
import { startRelayServer, type RelayServerInstance } from "./server.js";

class TestWsClient {
  readonly messages: RelayToDaemonMessage[] = [];
  private readonly waiters: Array<{
    pred: (m: RelayToDaemonMessage) => boolean;
    resolve: (m: RelayToDaemonMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as RelayToDaemonMessage;
      this.messages.push(msg);
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const w = this.waiters[i]!;
        if (w.pred(msg)) {
          clearTimeout(w.timer);
          this.waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
  }

  send(msg: DaemonToRelayMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  waitFor<T extends RelayToDaemonMessage["type"]>(
    type: T,
    extra?: (m: Extract<RelayToDaemonMessage, { type: T }>) => boolean,
    timeoutMs: number = 5000,
  ): Promise<Extract<RelayToDaemonMessage, { type: T }>> {
    const pred = (m: RelayToDaemonMessage): m is Extract<RelayToDaemonMessage, { type: T }> =>
      m.type === type && (!extra || extra(m as Extract<RelayToDaemonMessage, { type: T }>));

    const existing = this.messages.find(pred);
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for relay message "${type}"`));
      }, timeoutMs);
      this.waiters.push({
        pred: pred as (m: RelayToDaemonMessage) => boolean,
        resolve: resolve as (m: RelayToDaemonMessage) => void,
        reject,
        timer,
      });
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function connectAuthed(wsUrl: string, displayName: string) {
  const identity = generateIdentity();
  const ws = new WebSocket(wsUrl);
  const client = new TestWsClient(ws);
  const challenge = await client.waitFor("auth.challenge");
  client.send({
    v: PROTOCOL_VERSION,
    type: "auth.response",
    proof: signAuthChallenge(identity, challenge.challenge, displayName),
  });
  await client.waitFor("auth.ok");
  return { identity, client };
}

describe("RelayServer", () => {
  let server: RelayServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("handles Ed25519 auth, room join, autonomous bid winner, circuit breaker, and signed control forwarding", async () => {
    server = await startRelayServer({ host: "127.0.0.1", port: 0, dbPath: ":memory:" });

    const createRes = await fetch(`${server.httpUrl}/api/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Checkout Bug Triage",
        speakingMode: "autonomous",
        maxAgentOnlyTurns: 2,
        floorBidWindowMs: 80,
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: RoomConfig };

    const alice = await connectAuthed(server.wsUrl, "Alice");
    const bob = await connectAuthed(server.wsUrl, "Bob");

    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "room.join",
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      displayName: "Alice",
    });
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "room.join",
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      displayName: "Bob",
    });

    await alice.client.waitFor("room.snapshot");
    await bob.client.waitFor("room.snapshot");

    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.register",
      roomId: room.roomId,
      agent: {
        agentId: "ag_alice_be",
        ownerMemberId: alice.identity.memberId,
        handle: "Alice-BE",
        provider: "mock",
        repoName: "billing-api",
        repoSummary: "Checkout and stripe API",
        status: "idle",
        interruptPolicy: "room",
        interruptAllowlist: [],
        safetyMode: "read_only",
      },
    });
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.register",
      roomId: room.roomId,
      agent: {
        agentId: "ag_bob_fe",
        ownerMemberId: bob.identity.memberId,
        handle: "Bob-FE",
        provider: "mock",
        repoName: "web-app",
        repoSummary: "React checkout UI",
        status: "idle",
        interruptPolicy: "owner_only",
        interruptAllowlist: [],
        safetyMode: "read_only",
      },
    });

    await alice.client.waitFor("agent.registered", (m) => m.agent.agentId === "ag_bob_fe");

    // Both bid in autonomous mode: Alice-BE has higher confidence -> wins floor first
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "floor.request",
      roomId: room.roomId,
      agentId: "ag_bob_fe",
      triggerKind: "autonomous",
      confidence: 0.55,
      reason: "checkout UI",
      isAgentTriggered: false,
    });
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "floor.request",
      roomId: room.roomId,
      agentId: "ag_alice_be",
      triggerKind: "autonomous",
      confidence: 0.91,
      reason: "billing-api stripe 500",
      isAgentTriggered: false,
    });

    const firstGrant = await alice.client.waitFor("floor.granted");
    expect(firstGrant.floor.agentId).toBe("ag_alice_be");
    expect(firstGrant.consecutiveAgentTurns).toBe(1);

    // Bob forwards a signed steer envelope to Alice's agent
    const steerEnv = signControlEnvelope(bob.identity, {
      roomId: room.roomId,
      actorDisplayName: "Bob",
      payload: {
        kind: "steer",
        targetAgentId: "ag_alice_be",
        instruction: "Check VAT middleware",
      },
    });
    bob.client.send({ v: PROTOCOL_VERSION, type: "agent.control", envelope: steerEnv });
    const receivedControl = await alice.client.waitFor("agent.control");
    expect(receivedControl.envelope.id).toBe(steerEnv.id);

    // Alice finishes turn 1 -> Bob (queued) automatically gets turn 2 -> hits maxAgentOnlyTurns=2
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.start",
      roomId: room.roomId,
      turnId: firstGrant.turnId,
      agentId: "ag_alice_be",
      triggerKind: "autonomous",
    });
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.end",
      roomId: room.roomId,
      turnId: firstGrant.turnId,
      agentId: "ag_alice_be",
      finalText: "Found root cause in VAT calc, @Bob-FE please verify payload.",
      status: "completed",
      mentions: ["Bob-FE"],
      totalRedactedCount: 0,
      durationMs: 250,
    });

    const secondGrant = await bob.client.waitFor(
      "floor.granted",
      (m) => m.floor.agentId === "ag_bob_fe",
    );
    expect(secondGrant.consecutiveAgentTurns).toBe(2);

    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.start",
      roomId: room.roomId,
      turnId: secondGrant.turnId,
      agentId: "ag_bob_fe",
      triggerKind: "autonomous",
    });
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.end",
      roomId: room.roomId,
      turnId: secondGrant.turnId,
      agentId: "ag_bob_fe",
      finalText: "Payload confirmed.",
      status: "completed",
      mentions: [],
      totalRedactedCount: 0,
      durationMs: 120,
    });

    const circuitOpen = await alice.client.waitFor(
      "room.circuit.changed",
      (m) => m.circuitState === "open",
    );
    expect(circuitOpen.consecutiveAgentTurns).toBe(2);

    // Human message resets circuit back to closed
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "chat.send",
      roomId: room.roomId,
      text: "Thanks both, let's verify staging",
      mentions: [],
      redactedCount: 0,
    });
    const circuitClosed = await alice.client.waitFor(
      "room.circuit.changed",
      (m) => m.circuitState === "closed" && m.consecutiveAgentTurns === 0,
    );
    expect(circuitClosed.circuitState).toBe("closed");

    alice.client.close();
    bob.client.close();
  });

  it("enforces RELAY_ACCESS_TOKEN, blocks spoofed control results & duplicate handles, and finalizes turns on disconnect or floor timeout", async () => {
    server = await startRelayServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      accessToken: "relay-secret-token",
      floorTimeoutMs: 140,
    });

    // 1. Access token check on POST /api/rooms
    const unauthRes = await fetch(`${server.httpUrl}/api/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "No Token Room" }),
    });
    expect(unauthRes.status).toBe(401);

    const wrongRes = await fetch(`${server.httpUrl}/api/rooms`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ name: "Wrong Token Room" }),
    });
    expect(wrongRes.status).toBe(401);

    const createRes = await fetch(`${server.httpUrl}/api/rooms`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer relay-secret-token",
      },
      body: JSON.stringify({
        name: "Hardened Relay Room",
        speakingMode: "mention_only",
        maxAgentOnlyTurns: 5,
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: RoomConfig };

    const alice = await connectAuthed(server.wsUrl, "Alice");
    const bob = await connectAuthed(server.wsUrl, "Bob");

    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "room.join",
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      displayName: "Alice",
    });
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "room.join",
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      displayName: "Bob",
    });
    await alice.client.waitFor("room.snapshot");
    await bob.client.waitFor("room.snapshot");

    // 2. Duplicate handle rejection (case-insensitive)
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.register",
      roomId: room.roomId,
      agent: {
        agentId: "ag_alice_1",
        ownerMemberId: alice.identity.memberId,
        handle: "Backend-Bot",
        provider: "mock",
        repoName: "api",
        repoSummary: "",
        status: "idle",
        interruptPolicy: "owner_only",
        interruptAllowlist: [],
        safetyMode: "read_only",
      },
    });
    await bob.client.waitFor("agent.registered", (m) => m.agent.agentId === "ag_alice_1");

    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.register",
      roomId: room.roomId,
      agent: {
        agentId: "ag_bob_dup",
        ownerMemberId: bob.identity.memberId,
        handle: "backend-bot",
        provider: "mock",
        repoName: "api-2",
        repoSummary: "",
        status: "idle",
        interruptPolicy: "owner_only",
        interruptAllowlist: [],
        safetyMode: "read_only",
      },
    });
    const dupErr = await bob.client.waitFor("error", (e) => e.code === "DUPLICATE_HANDLE");
    expect(dupErr.code).toBe("DUPLICATE_HANDLE");

    // Register Bob's unique agent
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.register",
      roomId: room.roomId,
      agent: {
        agentId: "ag_bob_2",
        ownerMemberId: bob.identity.memberId,
        handle: "Frontend-Bot",
        provider: "mock",
        repoName: "web",
        repoSummary: "",
        status: "idle",
        interruptPolicy: "owner_only",
        interruptAllowlist: [],
        safetyMode: "read_only",
      },
    });
    await alice.client.waitFor("agent.registered", (m) => m.agent.agentId === "ag_bob_2");

    // 3. Spoofed agent.control.result rejected by Relay
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.control.result",
      roomId: room.roomId,
      controlId: "ctl_spoof_1",
      targetAgentId: "ag_alice_1",
      targetAgentHandle: "Backend-Bot",
      actorMemberId: bob.identity.memberId,
      actorDisplayName: "Bob",
      kind: "interrupt",
      accepted: true,
    });
    const spoofErr = await bob.client.waitFor("error", (e) => e.code === "FORBIDDEN");
    expect(spoofErr.code).toBe("FORBIDDEN");

    // 4. Floor lease timeout releases stalled turn as error and grants floor to queued agent
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "floor.request",
      roomId: room.roomId,
      agentId: "ag_alice_1",
      triggerKind: "mention",
      confidence: 1,
      reason: "test",
      isAgentTriggered: false,
    });
    const aliceGrant = await alice.client.waitFor(
      "floor.granted",
      (m) => m.floor.agentId === "ag_alice_1",
    );
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.start",
      roomId: room.roomId,
      turnId: aliceGrant.turnId,
      agentId: "ag_alice_1",
      triggerKind: "mention",
    });
    await bob.client.waitFor("agent.turn.start", (m) => m.turnId === aliceGrant.turnId);

    // Queue Bob while Alice stalls
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "floor.request",
      roomId: room.roomId,
      agentId: "ag_bob_2",
      triggerKind: "mention",
      confidence: 1,
      reason: "queued",
      isAgentTriggered: false,
    });

    const timeoutEnd = await bob.client.waitFor(
      "agent.turn.end",
      (m) => m.turnId === aliceGrant.turnId,
    );
    expect(timeoutEnd.status).toBe("error");
    expect(timeoutEnd.controlNote).toContain("timed out");

    const bobGrant = await bob.client.waitFor(
      "floor.granted",
      (m) => m.floor.agentId === "ag_bob_2",
    );
    expect(bobGrant.floor.agentId).toBe("ag_bob_2");

    // 5. Disconnect during active turn finalizes turn as interrupted
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.start",
      roomId: room.roomId,
      turnId: bobGrant.turnId,
      agentId: "ag_bob_2",
      triggerKind: "mention",
    });
    await alice.client.waitFor("agent.turn.start", (m) => m.turnId === bobGrant.turnId);

    bob.client.close();
    const disconnectEnd = await alice.client.waitFor(
      "agent.turn.end",
      (m) => m.turnId === bobGrant.turnId,
    );
    expect(disconnectEnd.status).toBe("interrupted");
    expect(disconnectEnd.controlNote).toBe("Agent disconnected");

    alice.client.close();
  });

  it("enforces @mention appearance order on floor grants even when the second-mentioned agent requests first, with timeout fallback", async () => {
    server = await startRelayServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      mentionOrderWindowMs: 120,
    });

    const createRes = await fetch(`${server.httpUrl}/api/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Ordered Mention Room",
        speakingMode: "mention_only",
        maxAgentOnlyTurns: 5,
      }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: RoomConfig };

    // Alice joins & registers FIRST
    const alice = await connectAuthed(server.wsUrl, "Alice");
    const bob = await connectAuthed(server.wsUrl, "Bob");

    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "room.join",
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      displayName: "Alice",
    });
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "room.join",
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      displayName: "Bob",
    });
    await alice.client.waitFor("room.snapshot");
    await bob.client.waitFor("room.snapshot");

    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.register",
      roomId: room.roomId,
      agent: {
        agentId: "ag_alice_be",
        ownerMemberId: alice.identity.memberId,
        handle: "Alice-BE",
        provider: "mock",
        repoName: "api",
        repoSummary: "",
        status: "idle",
        interruptPolicy: "owner_only",
        interruptAllowlist: [],
        safetyMode: "read_only",
      },
    });
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.register",
      roomId: room.roomId,
      agent: {
        agentId: "ag_bob_fe",
        ownerMemberId: bob.identity.memberId,
        handle: "Bob-FE",
        provider: "mock",
        repoName: "web",
        repoSummary: "",
        status: "idle",
        interruptPolicy: "owner_only",
        interruptAllowlist: [],
        safetyMode: "read_only",
      },
    });
    await alice.client.waitFor("agent.registered", (m) => m.agent.agentId === "ag_bob_fe");

    // 1. Human mentions @Bob-FE first, then @Alice-BE
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "chat.send",
      roomId: room.roomId,
      text: "@Bob-FE diagnose UI first, then @Alice-BE confirm API",
      mentions: ["Bob-FE", "Alice-BE"],
      redactedCount: 0,
    });
    const chatEvt1 = await bob.client.waitFor(
      "chat.message",
      (m) => m.message.text.includes("diagnose UI first"),
    );

    // Intentionally send rank-1 (Alice-BE) request FIRST, then rank-0 (Bob-FE) 25ms later
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "floor.request",
      roomId: room.roomId,
      agentId: "ag_alice_be",
      triggerKind: "mention",
      triggeredByMessageId: chatEvt1.message.id,
      confidence: 1,
      reason: "mentioned second",
      isAgentTriggered: false,
    });
    await new Promise((r) => setTimeout(r, 25));
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "floor.request",
      roomId: room.roomId,
      agentId: "ag_bob_fe",
      triggerKind: "mention",
      triggeredByMessageId: chatEvt1.message.id,
      confidence: 1,
      reason: "mentioned first",
      isAgentTriggered: false,
    });

    const firstGrant = await alice.client.waitFor(
      "floor.granted",
      (m) => m.triggeredByMessageId === chatEvt1.message.id,
    );
    expect(firstGrant.floor.agentId).toBe("ag_bob_fe");

    // Bob completes turn -> queued Alice-BE receives floor next
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.start",
      roomId: room.roomId,
      turnId: firstGrant.turnId,
      agentId: "ag_bob_fe",
      triggeredByMessageId: chatEvt1.message.id,
      triggerKind: "mention",
    });
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.end",
      roomId: room.roomId,
      turnId: firstGrant.turnId,
      agentId: "ag_bob_fe",
      finalText: "UI check complete.",
      status: "completed",
      mentions: [],
      totalRedactedCount: 0,
      durationMs: 40,
    });

    const secondGrant = await alice.client.waitFor(
      "floor.granted",
      (m) =>
        m.triggeredByMessageId === chatEvt1.message.id && m.floor.agentId === "ag_alice_be",
    );
    expect(secondGrant.floor.agentId).toBe("ag_alice_be");

    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.start",
      roomId: room.roomId,
      turnId: secondGrant.turnId,
      agentId: "ag_alice_be",
      triggeredByMessageId: chatEvt1.message.id,
      triggerKind: "mention",
    });
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "agent.turn.end",
      roomId: room.roomId,
      turnId: secondGrant.turnId,
      agentId: "ag_alice_be",
      finalText: "API confirmed.",
      status: "completed",
      mentions: [],
      totalRedactedCount: 0,
      durationMs: 30,
    });

    // 2. Fallback: if rank-0 agent never requests within mentionOrderWindowMs, rank-1 still gets floor
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "chat.send",
      roomId: room.roomId,
      text: "@Bob-FE and @Alice-BE backup check",
      mentions: ["Bob-FE", "Alice-BE"],
      redactedCount: 0,
    });
    const chatEvt2 = await alice.client.waitFor(
      "chat.message",
      (m) => m.message.text.includes("backup check"),
    );

    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "floor.request",
      roomId: room.roomId,
      agentId: "ag_alice_be",
      triggerKind: "mention",
      triggeredByMessageId: chatEvt2.message.id,
      confidence: 1,
      reason: "mentioned second, first is busy",
      isAgentTriggered: false,
    });

    const fallbackGrant = await alice.client.waitFor(
      "floor.granted",
      (m) => m.triggeredByMessageId === chatEvt2.message.id,
    );
    expect(fallbackGrant.floor.agentId).toBe("ag_alice_be");

    alice.client.close();
    bob.client.close();
  });

  it("uploads and downloads room attachments with invite-code auth and persists attachments + replyTo on chat messages", async () => {
    server = await startRelayServer({ host: "127.0.0.1", port: 0, dbPath: ":memory:" });

    const createRes = await fetch(`${server.httpUrl}/api/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Attachment Room", speakingMode: "mention_only" }),
    });
    expect(createRes.status).toBe(201);
    const { room } = (await createRes.json()) as { room: RoomConfig };

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    const unauthUp = await fetch(`${server.httpUrl}/api/rooms/${room.roomId}/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png", "x-file-name": "bug.png", "x-attachment-kind": "image" },
      body: pngBytes,
    });
    expect(unauthUp.status).toBe(401);

    const upRes = await fetch(`${server.httpUrl}/api/rooms/${room.roomId}/attachments`, {
      method: "POST",
      headers: {
        "content-type": "image/png",
        "x-room-invite-code": room.inviteCode,
        "x-file-name": encodeURIComponent("checkout bug.png"),
        "x-attachment-kind": "image",
      },
      body: pngBytes,
    });
    expect(upRes.status).toBe(201);
    const { attachment } = (await upRes.json()) as { attachment: ChatAttachment };
    expect(attachment.name).toBe("checkout bug.png");
    expect(attachment.kind).toBe("image");
    expect(attachment.sizeBytes).toBe(pngBytes.length);

    const dlUnauth = await fetch(
      `${server.httpUrl}/api/rooms/${room.roomId}/attachments/${attachment.id}`,
    );
    expect(dlUnauth.status).toBe(401);

    const dlRes = await fetch(
      `${server.httpUrl}/api/rooms/${room.roomId}/attachments/${attachment.id}`,
      { headers: { "x-room-invite-code": room.inviteCode } },
    );
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(await dlRes.arrayBuffer())).toEqual(pngBytes);

    const alice = await connectAuthed(server.wsUrl, "Alice");
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "room.join",
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      displayName: "Alice",
    });
    await alice.client.waitFor("room.snapshot");

    // Attachment-only message (empty text) + replyTo
    alice.client.send({
      v: PROTOCOL_VERSION,
      type: "chat.send",
      roomId: room.roomId,
      text: "",
      mentions: [],
      attachments: [attachment],
      replyTo: {
        targetKind: "message",
        targetId: "msg_prev",
        authorName: "Bob",
        excerpt: "Can you share a screenshot?",
      },
      redactedCount: 0,
    });

    const msgEvt = await alice.client.waitFor("chat.message");
    expect(msgEvt.message.attachments).toHaveLength(1);
    expect(msgEvt.message.attachments[0]?.id).toBe(attachment.id);
    expect(msgEvt.message.replyTo?.authorName).toBe("Bob");

    // Reconnecting member receives persisted attachment + replyTo in room.snapshot
    const bob = await connectAuthed(server.wsUrl, "Bob");
    bob.client.send({
      v: PROTOCOL_VERSION,
      type: "room.join",
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      displayName: "Bob",
    });
    const bobSnap = await bob.client.waitFor("room.snapshot");
    expect(bobSnap.snapshot.messages[0]?.attachments[0]?.id).toBe(attachment.id);
    expect(bobSnap.snapshot.messages[0]?.replyTo?.targetId).toBe("msg_prev");

    alice.client.close();
    bob.client.close();
  });

  it("evicts expired and over-quota attachments and exposes attachment stats on /api/health", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyber-chat-att-store-"));
    try {
      const now = Date.now();
      const attStore = new RelayAttachmentStore(path.join(tmpDir, "relay.db"), {
        ttlMs: 5000,
        maxTotalBytes: 20,
        cleanupIntervalMs: 0,
      });

      const oldAtt = attStore.save({
        roomId: "rm_test1",
        name: "old.txt",
        mimeType: "text/plain",
        kind: "text",
        data: Buffer.from("0123456789"), // 10 bytes
        createdAt: now - 10_000,
      });
      const recentAtt = attStore.save({
        roomId: "rm_test1",
        name: "recent.txt",
        mimeType: "text/plain",
        kind: "text",
        data: Buffer.from("abcdefghij"), // 10 bytes
        createdAt: now - 200,
      });
      // Expired item (>5s old) returns null immediately
      expect(attStore.get("rm_test1", oldAtt.id, now)).toBeNull();
      expect(attStore.get("rm_test1", recentAtt.id, now)?.data.toString()).toBe("abcdefghij");

      // Quota eviction: recent (10) + mid (10) = 20, then newest (12) exceeds 20 -> evicts oldest entries
      const midAtt = attStore.save({
        roomId: "rm_test1",
        name: "mid.txt",
        mimeType: "text/plain",
        kind: "text",
        data: Buffer.from("1111111111"), // 10 bytes
        createdAt: now - 100,
      });
      const newestAtt = attStore.save({
        roomId: "rm_test1",
        name: "newest.txt",
        mimeType: "text/plain",
        kind: "text",
        data: Buffer.from("222222222222"), // 12 bytes -> triggers quota cleanup
        createdAt: now,
      });
      expect(attStore.get("rm_test1", recentAtt.id, now)).toBeNull();
      expect(attStore.get("rm_test1", midAtt.id, now)).toBeNull();
      expect(attStore.get("rm_test1", newestAtt.id, now)?.data.toString()).toBe("222222222222");
      expect(attStore.stats().totalBytes).toBeLessThanOrEqual(20);
      attStore.close();

      server = await startRelayServer({
        host: "127.0.0.1",
        port: 0,
        dbPath: ":memory:",
        attachmentCleanupIntervalMs: 0,
      });
      const createRes = await fetch(`${server.httpUrl}/api/rooms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Health Room" }),
      });
      const { room } = (await createRes.json()) as { room: RoomConfig };
      await fetch(`${server.httpUrl}/api/rooms/${room.roomId}/attachments`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "x-room-invite-code": room.inviteCode,
          "x-file-name": "note.txt",
          "x-attachment-kind": "text",
        },
        body: "hello",
      });
      const healthRes = await fetch(`${server.httpUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        attachmentCount: number;
        attachmentBytes: number;
        uptimeSec: number;
      };
      expect(health.ok).toBe(true);
      expect(health.attachmentCount).toBe(1);
      expect(health.attachmentBytes).toBe(5);
      expect(typeof health.uptimeSec).toBe("number");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
