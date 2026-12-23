import { afterEach, describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createIceConfig, loadConfig, type AppConfig } from '../src/config.ts';
import { PROTOCOL_VERSION, normalizeRoomCode } from '../../shared/protocol.js';
import {
  CLOSE_JOIN_TIMEOUT,
  CLOSE_POLICY,
  CLOSE_REPLACED,
  CLOSE_ROOM_FULL,
  CLOSE_SERVER_BUSY,
} from '../src/signaling.ts';
import { startServer, type RunningServer } from '../src/server.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_STATIC = resolve(HERE, 'fixtures', 'static');
const ALICE = 'a'.repeat(32);
const BOB = 'b'.repeat(32);
const CAROL = 'c'.repeat(32);
const ALICE_TOKEN = `${ALICE}-resume`;
const BOB_TOKEN = `${BOB}-resume`;
const CAROL_TOKEN = `${CAROL}-resume`;
const OFFER_SDP = 'v=0\r\nv=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const ANSWER_SDP = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

type Json = Record<string, any>;

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({
      STUN_URLS: 'stun:stun.test.invalid:3478',
      STATIC_DIR: '',
      PORT: '0',
    }),
    heartbeatIntervalMs: 10_000,
    clientTimeoutMs: 30_000,
    joinTimeoutMs: 10_000,
    sessionGraceMs: 120,
    ...overrides,
  };
}

const servers: RunningServer[] = [];
const clients: TestClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) {
    try {
      client.ws.close();
    } catch {
      // Already closed.
    }
  }
  for (const running of servers.splice(0)) running.stop();
});

function testServer(overrides: Partial<AppConfig> = {}): RunningServer {
  const running = startServer(makeConfig(overrides), { port: 0 });
  servers.push(running);
  return running;
}

function wsUrl(running: RunningServer): string {
  return running.url.replace(/^http/, 'ws') + '/ws';
}

interface Waiter {
  predicate: (message: Json) => boolean;
  resolve: (message: Json) => void;
  timer: ReturnType<typeof setTimeout>;
}

class TestClient {
  ws: WebSocket;
  opened: Promise<void>;
  closed: Promise<{ code: number; reason: string }>;
  inbox: Json[] = [];
  waiters: Waiter[] = [];

  constructor(url: string, readonly autoPong = true) {
    this.ws = new WebSocket(url);
    clients.push(this);
    this.opened = new Promise<void>((resolveOpen, rejectOpen) => {
      this.ws.onopen = () => resolveOpen();
      this.ws.onerror = () => rejectOpen(new Error('WebSocket failed to open'));
    });
    this.closed = new Promise((resolveClose) => {
      this.ws.onclose = (event) => resolveClose({ code: event.code, reason: event.reason });
    });
    this.ws.onmessage = (event) => {
      let message: Json;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        throw new Error(`Server sent non-JSON data: ${String(event.data)}`);
      }
      if (message.type === 'ping') {
        if (this.autoPong) this.send({ type: 'pong' });
        return;
      }
      const index = this.waiters.findIndex((waiter) => waiter.predicate(message));
      if (index >= 0) {
        const [waiter] = this.waiters.splice(index, 1);
        clearTimeout(waiter!.timer);
        waiter!.resolve(message);
      } else {
        this.inbox.push(message);
      }
    };
  }

  async open(): Promise<this> {
    await this.opened;
    return this;
  }

  send(payload: unknown): void {
    this.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  join(
    roomId: string,
    clientId: string,
    name: string,
    resumeToken = `${clientId}-resume`,
  ): void {
    this.send({ type: 'join', roomId, clientId, name, resumeToken });
  }

  next(predicate: (message: Json) => boolean = () => true, timeoutMs = 1500): Promise<Json> {
    const index = this.inbox.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.inbox.splice(index, 1)[0]!);
    return new Promise<Json>((resolveNext, rejectNext) => {
      const waiter: Waiter = {
        predicate,
        resolve: (message) => {
          clearTimeout(waiter.timer);
          resolveNext(message);
        },
        timer: setTimeout(() => {
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) this.waiters.splice(at, 1);
          rejectNext(new Error(`Timed out waiting for message. Inbox: ${JSON.stringify(this.inbox)}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  noMessage(predicate: (message: Json) => boolean, waitMs = 120): Promise<void> {
    return new Promise((resolveNone, rejectNone) => {
      const found = this.inbox.find(predicate);
      if (found) {
        rejectNone(new Error(`Unexpected message: ${JSON.stringify(found)}`));
        return;
      }
      const waiter: Waiter = {
        predicate,
        resolve: (message) => {
          clearTimeout(waiter.timer);
          rejectNone(new Error(`Unexpected message: ${JSON.stringify(message)}`));
        },
        timer: setTimeout(() => {
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) this.waiters.splice(at, 1);
          resolveNone();
        }, waitMs),
      };
      this.waiters.push(waiter);
    });
  }
}

async function connect(running: RunningServer, autoPong = true): Promise<TestClient> {
  return new TestClient(wsUrl(running), autoPong).open();
}

async function joinedPair(running: RunningServer, roomId = 'abcd2345efgh', bobAutoPong = true) {
  const alice = await connect(running);
  alice.join(roomId, ALICE, 'Alice');
  const aliceWelcome = await alice.next((m) => m.type === 'welcome');
  const bob = await connect(running, bobAutoPong);
  bob.join(roomId, BOB, 'Bob');
  const bobWelcome = await bob.next((m) => m.type === 'welcome');
  const aliceJoined = await alice.next((m) => m.type === 'peer-joined');
  return { alice, bob, aliceWelcome, bobWelcome, aliceJoined, roomId };
}

describe('HTTP surface', () => {
  test('health reports capacity without leaking room contents', async () => {
    const running = testServer();
    const response = await fetch(`${running.url}/api/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
    const body = (await response.json()) as Json;
    expect(body).toMatchObject({
      status: 'ok',
      service: 'appcall-signaling',
      protocol: PROTOCOL_VERSION,
      rooms: 0,
      participants: 0,
      sockets: 0,
    });
    expect(JSON.stringify(body)).not.toContain('roomId');
    const post = await fetch(`${running.url}/api/health`, { method: 'POST' });
    expect(post.status).toBe(405);
  });

  test('ice returns configured STUN and supports short-lived TURN credentials', () => {
    const config = makeConfig({
      turnUrls: ['turn:turn.test.invalid:3478'],
      turnSharedSecret: 'test-shared-secret',
      turnTtlSeconds: 600,
    });
    const ice = createIceConfig(config, 1_700_000_000_000);
    expect(ice.iceServers[0]).toEqual({ urls: ['stun:stun.test.invalid:3478'] });
    const turn = ice.iceServers[1]!;
    expect(turn.urls).toEqual(['turn:turn.test.invalid:3478']);
    expect(turn.username).toMatch(/^\d+:appcall$/);
    expect(Number(turn.username!.split(':')[0])).toBe(1_700_000_600);
    expect(typeof turn.credential).toBe('string');
    expect(turn.credential!.length).toBeGreaterThan(20);
    expect(ice.ttlSeconds).toBe(600);
    expect(ice.iceTransportPolicy).toBe('all');
  });

  test('ice endpoint and origin allow-list behave as configured', async () => {
    const running = testServer({ allowedOrigins: new Set(['https://host.test']) });
    const blocked = await fetch(`${running.url}/api/ice`, {
      headers: { origin: 'https://evil.test' },
    });
    expect(blocked.status).toBe(403);
    const allowed = await fetch(`${running.url}/api/ice`, {
      headers: { origin: 'https://host.test' },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://host.test');
    const body = (await allowed.json()) as Json;
    expect(body.iceServers).toEqual([{ urls: ['stun:stun.test.invalid:3478'] }]);
    expect(body.iceTransportPolicy).toBe('all');
    // Same-origin GETs and infrastructure probes do not necessarily send Origin.
    const probe = await fetch(`${running.url}/api/ice`);
    expect(probe.status).toBe(200);
    expect((await probe.json()) as Json).toHaveProperty('iceServers');
    const wsBlocked = await fetch(`${running.url}/ws`, {
      headers: { origin: 'https://evil.test', upgrade: 'websocket' },
    });
    expect(wsBlocked.status).toBe(403);
    const plain = await fetch(`${running.url}/ws`, {
      headers: { origin: 'https://host.test' },
    });
    expect(plain.status).toBe(426);
  });

  test('serves the built client, SPA fallback, and hashed assets safely', async () => {
    const running = testServer({ staticDir: FIXTURE_STATIC });
    const root = await fetch(`${running.url}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toContain('text/html');
    expect(root.headers.get('cache-control')).toBe('no-cache');
    expect(await root.text()).toContain('appCall fixture');

    const route = await fetch(`${running.url}/join/some-room`);
    expect(route.status).toBe(200);
    expect(route.headers.get('content-type')).toContain('text/html');

    const asset = await fetch(`${running.url}/assets/app-abc123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('text/javascript');
    expect(asset.headers.get('cache-control')).toContain('immutable');

    const missingAsset = await fetch(`${running.url}/assets/missing.js`);
    expect(missingAsset.status).toBe(404);

    const traversal = await fetch(`${running.url}/..%2f..%2fpackage.json`);
    expect(traversal.status).toBe(404);
    const packageText = await traversal.text();
    expect(packageText).not.toContain('"name"');
  });
});

describe('rooms and signaling', () => {
  test('two participants join, receive roles, and relay all signal types', async () => {
    const running = testServer();
    const roomId = 'abcd2345efgh';

    const alice = await connect(running);
    alice.join(roomId.toUpperCase(), ALICE, '  Alice   Example ');
    const aliceWelcome = await alice.next((m) => m.type === 'welcome');
    expect(aliceWelcome).toMatchObject({
      protocol: PROTOCOL_VERSION,
      roomId,
      you: { id: ALICE, name: 'Alice Example' },
      peers: [],
      maxParticipants: 2,
      resumed: false,
      pairChanged: false,
      initiator: false,
      epoch: 1,
    });

    const bob = await connect(running);
    bob.join(roomId, BOB, 'Bob');
    const bobWelcome = await bob.next((m) => m.type === 'welcome');
    expect(bobWelcome.peers).toEqual([{ id: ALICE, name: 'Alice Example', online: true }]);
    expect(bobWelcome).toMatchObject({
      resumed: false,
      pairChanged: false,
      initiator: false,
      epoch: 2,
    });
    const aliceJoined = await alice.next((m) => m.type === 'peer-joined');
    expect(aliceJoined).toEqual({
      type: 'peer-joined',
      peer: { id: BOB, name: 'Bob', online: true },
      initiator: true,
    });
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2, sockets: 2 });

    alice.send({ type: 'signal', signal: { type: 'offer', sdp: OFFER_SDP } });
    expect(await bob.next((m) => m.type === 'signal')).toEqual({
      type: 'signal',
      from: ALICE,
      signal: { type: 'offer', sdp: OFFER_SDP },
    });

    bob.send({ type: 'signal', signal: { type: 'answer', sdp: ANSWER_SDP } });
    expect(await alice.next((m) => m.type === 'signal')).toMatchObject({
      from: BOB,
      signal: { type: 'answer', sdp: ANSWER_SDP },
    });

    bob.send({
      type: 'signal',
      signal: {
        type: 'candidate',
        candidate: {
          candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 50000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
          usernameFragment: 'abcd',
        },
      },
    });
    expect(await alice.next((m) => m.type === 'signal' && m.signal.type === 'candidate')).toEqual({
      type: 'signal',
      from: BOB,
      signal: {
        type: 'candidate',
        candidate: {
          candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 50000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
          usernameFragment: 'abcd',
        },
      },
    });

    bob.send({ type: 'restart-request' });
    expect(await alice.next((m) => m.type === 'restart-request')).toEqual({
      type: 'restart-request',
      from: BOB,
    });

    // A malformed signal is rejected without removing the participant.
    bob.send({ type: 'signal', signal: { type: 'offer', sdp: 'not-sdp' } });
    const error = await bob.next((m) => m.type === 'error');
    expect(error).toMatchObject({ code: 'INVALID_SIGNAL', fatal: false });
    bob.send({ type: 'signal', signal: { type: 'answer', sdp: ANSWER_SDP } });
    expect(await alice.next((m) => m.type === 'signal')).toMatchObject({
      from: BOB,
      signal: { type: 'answer', sdp: ANSWER_SDP },
    });
    expect(running.app.hub.stats().participants).toBe(2);
  });

  test('a third participant is refused and nobody is evicted', async () => {
    const running = testServer();
    const { alice, bob, roomId } = await joinedPair(running);
    const carol = await connect(running);
    carol.join(roomId, CAROL, 'Carol');
    const error = await carol.next((m) => m.type === 'error');
    expect(error).toMatchObject({ code: 'ROOM_FULL', fatal: true });
    expect((await carol.closed).code).toBe(CLOSE_ROOM_FULL);
    await alice.noMessage((m) => m.type === 'peer-joined' || m.type === 'peer-left');
    await bob.noMessage((m) => m.type === 'peer-joined' || m.type === 'peer-left');
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2 });
  });

  test('explicit leave is immediate while an abrupt disconnect holds the seat for grace', async () => {
    const running = testServer({ sessionGraceMs: 100 });
    const { alice, bob, roomId } = await joinedPair(running);

    bob.send({ type: 'leave' });
    expect((await bob.closed).code).toBe(1000);
    await Bun.sleep(15);
    expect(await alice.next((m) => m.type === 'peer-left')).toEqual({
      type: 'peer-left',
      peerId: BOB,
      reason: 'left',
    });
    await alice.noMessage((m) => m.type === 'peer-state', 40);
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 1, sockets: 1 });

    const carol = await connect(running);
    carol.join(roomId, CAROL, 'Carol');
    const carolWelcome = await carol.next((m) => m.type === 'welcome');
    expect(carolWelcome).toMatchObject({ resumed: false, pairChanged: false, initiator: false });
    expect(carolWelcome.peers).toEqual([{ id: ALICE, name: 'Alice', online: true }]);
    const rejoined = await alice.next((m) => m.type === 'peer-joined');
    expect(rejoined.peer).toEqual({ id: CAROL, name: 'Carol', online: true });
    expect(rejoined.initiator).toBe(true);

    // Closing without a leave frame marks the peer offline, but keeps the seat
    // and the room for the grace window.
    carol.ws.close();
    await carol.closed;
    expect(await alice.next((m) => m.type === 'peer-state')).toEqual({
      type: 'peer-state',
      peer: { id: CAROL, name: 'Carol', online: false },
    });
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2, sockets: 1 });
    expect(await alice.next((m) => m.type === 'peer-left', 600)).toMatchObject({
      peerId: CAROL,
      reason: 'disconnected',
    });
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 1, sockets: 1 });

    alice.ws.close();
    await alice.closed;
    await Bun.sleep(160);
    expect(running.app.hub.stats()).toMatchObject({ rooms: 0, participants: 0, sockets: 0 });
  });

  test('reconnecting with the same id and token replaces a stale socket without re-offering', async () => {
    const running = testServer({ sessionGraceMs: 400 });
    const { alice, bob, roomId, aliceWelcome } = await joinedPair(running);
    const oldAliceClosed = alice.closed;
    const staleAlice = alice.ws;

    const aliceAgain = await connect(running);
    aliceAgain.join(roomId, ALICE, 'Alice', ALICE_TOKEN);
    const welcome = await aliceAgain.next((m) => m.type === 'welcome');
    expect(welcome).toMatchObject({
      you: { id: ALICE, name: 'Alice' },
      resumed: true,
      pairChanged: false,
      initiator: true,
      epoch: aliceWelcome.epoch + 1,
    });
    expect(welcome.peers).toEqual([{ id: BOB, name: 'Bob', online: true }]);
    expect((await oldAliceClosed).code).toBe(CLOSE_REPLACED);
    // No peer-joined, peer-left, or peer-state: from Bob's point of view this
    // is the same online participant and the same WebRTC session.
    await bob.noMessage(
      (m) => m.type === 'peer-joined' || m.type === 'peer-left' || m.type === 'peer-state',
      160,
    );
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2, sockets: 2 });

    // A frame from the old socket object cannot be sent after it is closed.
    expect(staleAlice.readyState).not.toBe(WebSocket.OPEN);
    aliceAgain.send({ type: 'signal', signal: { type: 'offer', sdp: OFFER_SDP } });
    expect(await bob.next((m) => m.type === 'signal')).toMatchObject({
      from: ALICE,
      signal: { type: 'offer', sdp: OFFER_SDP },
    });
  });

  test('a short socket drop holds the seat and a pure resume sends no new offer', async () => {
    const running = testServer({ sessionGraceMs: 500 });
    const { alice, bob, roomId, aliceWelcome } = await joinedPair(running);
    await bob.ws.close();
    await bob.closed;

    expect(await alice.next((m) => m.type === 'peer-state')).toEqual({
      type: 'peer-state',
      peer: { id: BOB, name: 'Bob', online: false },
    });
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2, sockets: 1 });
    await alice.noMessage((m) => m.type === 'peer-left' || m.type === 'peer-joined', 80);

    const bobAgain = await connect(running);
    bobAgain.join(roomId, BOB, 'Bob', BOB_TOKEN);
    const resumed = await bobAgain.next((m) => m.type === 'welcome');
    expect(resumed).toMatchObject({
      resumed: true,
      pairChanged: false,
      initiator: false,
      epoch: aliceWelcome.epoch + 1,
    });
    expect(resumed.peers).toEqual([{ id: ALICE, name: 'Alice', online: true }]);
    expect(await alice.next((m) => m.type === 'peer-state')).toEqual({
      type: 'peer-state',
      peer: { id: BOB, name: 'Bob', online: true },
    });
    // The actual renegotiation signal must not be emitted for a pure resume.
    await alice.noMessage((m) => m.type === 'peer-joined' || m.type === 'peer-left', 100);
    await bobAgain.noMessage((m) => m.type === 'peer-joined' || m.type === 'peer-left', 60);
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2, sockets: 2 });

    bobAgain.send({ type: 'signal', signal: { type: 'answer', sdp: ANSWER_SDP } });
    expect(await alice.next((m) => m.type === 'signal')).toMatchObject({
      from: BOB,
      signal: { type: 'answer', sdp: ANSWER_SDP },
    });
  });

  test('both seats can drop and resume in either order without a peer-joined trigger', async () => {
    const running = testServer({ sessionGraceMs: 500 });
    const { alice, bob, roomId, aliceWelcome } = await joinedPair(running);
    const originalEpoch = aliceWelcome.epoch + 1;
    await alice.ws.close();
    await alice.closed;
    await bob.ws.close();
    await bob.closed;

    const aliceAgain = await connect(running);
    aliceAgain.join(roomId, ALICE, 'Alice', ALICE_TOKEN);
    const first = await aliceAgain.next((m) => m.type === 'welcome');
    expect(first).toMatchObject({
      resumed: true,
      pairChanged: false,
      initiator: true,
      epoch: originalEpoch,
    });
    expect(first.peers).toEqual([{ id: BOB, name: 'Bob', online: false }]);

    const bobAgain = await connect(running);
    bobAgain.join(roomId, BOB, 'Bob', BOB_TOKEN);
    const second = await bobAgain.next((m) => m.type === 'welcome');
    expect(second).toMatchObject({
      resumed: true,
      pairChanged: false,
      initiator: false,
      epoch: originalEpoch,
    });
    expect(second.peers).toEqual([{ id: ALICE, name: 'Alice', online: true }]);
    expect(await aliceAgain.next((m) => m.type === 'peer-state')).toEqual({
      type: 'peer-state',
      peer: { id: BOB, name: 'Bob', online: true },
    });
    await aliceAgain.noMessage((m) => m.type === 'peer-joined', 80);
    await bobAgain.noMessage((m) => m.type === 'peer-joined', 80);
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2, sockets: 2 });
  });

  test('a new participant may take the other seat during grace; the returning seat re-pairs', async () => {
    const running = testServer({ sessionGraceMs: 500 });
    const alice = await connect(running);
    const roomId = 'mnpq2345rstu';
    alice.join(roomId, ALICE, 'Alice', ALICE_TOKEN);
    await alice.next((m) => m.type === 'welcome');
    await alice.ws.close();
    await alice.closed;

    const bob = await connect(running);
    bob.join(roomId, BOB, 'Bob', BOB_TOKEN);
    const bobWelcome = await bob.next((m) => m.type === 'welcome');
    expect(bobWelcome).toMatchObject({ resumed: false, pairChanged: false, initiator: false });
    expect(bobWelcome.peers).toEqual([{ id: ALICE, name: 'Alice', online: false }]);

    const aliceAgain = await connect(running);
    aliceAgain.join(roomId, ALICE, 'Alice', ALICE_TOKEN);
    const resumed = await aliceAgain.next((m) => m.type === 'welcome');
    expect(resumed).toMatchObject({
      resumed: true,
      pairChanged: true,
      initiator: false,
    });
    expect(resumed.peers).toEqual([{ id: BOB, name: 'Bob', online: true }]);
    const bobJoined = await bob.next((m) => m.type === 'peer-joined');
    expect(bobJoined).toEqual({
      type: 'peer-joined',
      peer: { id: ALICE, name: 'Alice', online: true },
      initiator: true,
    });

    // Bob is the active offerer for the fresh pairing; Alice receives it.
    bob.send({ type: 'signal', signal: { type: 'offer', sdp: OFFER_SDP } });
    expect(await aliceAgain.next((m) => m.type === 'signal')).toMatchObject({
      from: BOB,
      signal: { type: 'offer', sdp: OFFER_SDP },
    });
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2, sockets: 2 });
  });

  test('two seats that resume separately still establish an offerer when the second returns', async () => {
    const running = testServer({ sessionGraceMs: 500 });
    const alice = await connect(running);
    const roomId = 'pqrs2345tuvw';
    alice.join(roomId, ALICE, 'Alice', ALICE_TOKEN);
    await alice.next((m) => m.type === 'welcome');
    await alice.ws.close();
    await alice.closed;

    const bob = await connect(running);
    bob.join(roomId, BOB, 'Bob', BOB_TOKEN);
    await bob.next((m) => m.type === 'welcome');
    await bob.ws.close();
    await bob.closed;

    const aliceAgain = await connect(running);
    aliceAgain.join(roomId, ALICE, 'Alice', ALICE_TOKEN);
    const aliceWelcome = await aliceAgain.next((m) => m.type === 'welcome');
    expect(aliceWelcome).toMatchObject({
      resumed: true,
      pairChanged: true,
      initiator: false,
    });
    expect(aliceWelcome.peers).toEqual([{ id: BOB, name: 'Bob', online: false }]);

    // Bob's epoch already matches the room, but no offerer was ever selected.
    // The server must recognise that this pair has not negotiated yet.
    const bobAgain = await connect(running);
    bobAgain.join(roomId, BOB, 'Bob', BOB_TOKEN);
    const bobWelcome = await bobAgain.next((m) => m.type === 'welcome');
    expect(bobWelcome).toMatchObject({
      resumed: true,
      pairChanged: true,
      initiator: false,
    });
    expect(bobWelcome.peers).toEqual([{ id: ALICE, name: 'Alice', online: true }]);
    expect(await aliceAgain.next((m) => m.type === 'peer-joined')).toEqual({
      type: 'peer-joined',
      peer: { id: BOB, name: 'Bob', online: true },
      initiator: true,
    });
  });

  test('a wrong resume token cannot hijack a live or held seat', async () => {
    const running = testServer({ sessionGraceMs: 500 });
    const { alice, bob, roomId } = await joinedPair(running);
    await bob.ws.close();
    await bob.closed;
    await alice.next((m) => m.type === 'peer-state');

    const attacker = await connect(running);
    attacker.join(roomId, BOB, 'Intruder', 'x'.repeat(48));
    expect(await attacker.next((m) => m.type === 'error')).toMatchObject({
      code: 'INVALID_SESSION',
      fatal: true,
    });
    expect((await attacker.closed).code).toBe(CLOSE_POLICY);
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 2, sockets: 1 });
    await alice.noMessage((m) => m.type === 'peer-left' || m.type === 'peer-state', 60);

    const realBob = await connect(running);
    realBob.join(roomId, BOB, 'Bob', BOB_TOKEN);
    expect(await realBob.next((m) => m.type === 'welcome')).toMatchObject({
      resumed: true,
      pairChanged: false,
      epoch: 2,
    });
    expect(await alice.next((m) => m.type === 'peer-state')).toEqual({
      type: 'peer-state',
      peer: { id: BOB, name: 'Bob', online: true },
    });
  });

  test('invalid input before joining receives an error and closes the socket', async () => {
    const running = testServer();
    const cases: Array<{ raw: string; code: string }> = [
      { raw: '{not-json', code: 'INVALID_JSON' },
      { raw: JSON.stringify({ type: 'join', roomId: 'short', clientId: ALICE, resumeToken: ALICE_TOKEN, name: 'A' }), code: 'INVALID_ROOM' },
      { raw: JSON.stringify({ type: 'join', roomId: 'abcd2345efgh', clientId: 'bad id', resumeToken: ALICE_TOKEN, name: 'A' }), code: 'INVALID_CLIENT' },
      { raw: JSON.stringify({ type: 'join', roomId: 'abcd2345efgh', clientId: ALICE, resumeToken: 'too-short', name: 'A' }), code: 'INVALID_SESSION' },
      { raw: JSON.stringify({ type: 'join', roomId: 'abcd2345efgh', clientId: ALICE, resumeToken: ALICE_TOKEN, name: '   ' }), code: 'INVALID_NAME' },
      { raw: JSON.stringify({ type: 'unknown' }), code: 'UNKNOWN_TYPE' },
      { raw: JSON.stringify({ type: 'signal', signal: { type: 'offer', sdp: OFFER_SDP } }), code: 'NOT_JOINED' },
    ];
    for (const entry of cases) {
      const client = await connect(running);
      client.send(entry.raw);
      const message = await client.next((m) => m.type === 'error');
      expect(message).toMatchObject({ code: entry.code, fatal: true });
      expect((await client.closed).code).toBe(CLOSE_POLICY);
    }
    expect(running.app.hub.stats()).toMatchObject({ rooms: 0, participants: 0 });
  });

  test('server caps room count with a clear fatal error', async () => {
    const running = testServer({ maxRooms: 1 });
    const alice = await connect(running);
    alice.join('abcd2345efgh', ALICE, 'Alice');
    await alice.next((m) => m.type === 'welcome');
    const bob = await connect(running);
    bob.join('bcde3456fghj', BOB, 'Bob');
    expect(await bob.next((m) => m.type === 'error')).toMatchObject({
      code: 'SERVER_BUSY',
      fatal: true,
    });
    expect((await bob.closed).code).toBe(CLOSE_SERVER_BUSY);
    expect(running.app.hub.stats().rooms).toBe(1);
  });
});

describe('liveness', () => {
  test('sends application pings and removes a participant that stops answering', async () => {
    const running = testServer({
      heartbeatIntervalMs: 30,
      clientTimeoutMs: 180,
      joinTimeoutMs: 500,
    });
    const { alice, bob } = await joinedPair(running, 'ghjk4567mnpq', false);
    // The bob test client has auto-pong disabled; alice keeps answering.
    expect(bob.autoPong).toBe(false);
    expect(await alice.next((m) => m.type === 'peer-left', 1500)).toMatchObject({
      type: 'peer-left',
      peerId: BOB,
      reason: 'disconnected',
    });
    expect((await bob.closed).code).toBe(CLOSE_POLICY);
    expect(running.app.hub.stats()).toMatchObject({ rooms: 1, participants: 1 });
  });

  test('a socket that never joins is closed after the join timeout', async () => {
    const running = testServer({
      heartbeatIntervalMs: 25,
      joinTimeoutMs: 80,
    });
    const idle = await connect(running);
    expect((await idle.closed).code).toBe(CLOSE_JOIN_TIMEOUT);
    expect(running.app.hub.stats()).toMatchObject({ rooms: 0, sockets: 0 });
  });
});

test('loadConfig rejects incomplete TURN credentials and normalizes room input', () => {
  expect(() =>
    loadConfig({
      TURN_URLS: 'turn:turn.test.invalid:3478',
      STATIC_DIR: '',
    }),
  ).toThrow(/TURN_SHARED_SECRET/);
  expect(normalizeRoomCode(' ABCD-2345 EFGH ')).toBe('abcd2345efgh');
  expect(loadConfig({ STATIC_DIR: '', ICE_TRANSPORT_POLICY: 'relay' }).iceTransportPolicy).toBe(
    'relay',
  );
  expect(() => loadConfig({ STATIC_DIR: '', ICE_TRANSPORT_POLICY: 'sometimes' })).toThrow(
    /ICE_TRANSPORT_POLICY/,
  );
});
