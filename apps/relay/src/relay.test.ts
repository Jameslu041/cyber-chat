import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  type DaemonToRelayMessage,
  type RelayToDaemonMessage,
  type RoomConfig,
} from "@cyber-chat/protocol";
import { generateIdentity, signAuthChallenge, signControlEnvelope } from "@cyber-chat/core";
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
});
