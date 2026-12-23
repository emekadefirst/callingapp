import { timingSafeEqual } from 'node:crypto';
import type { ServerWebSocket } from 'bun';
import {
  MAX_MESSAGE_BYTES,
  MAX_PARTICIPANTS,
  PROTOCOL_VERSION,
  parseClientMessage,
} from '../../shared/protocol.js';
import type { AppConfig } from './config.ts';

export const CLOSE_REPLACED = 4001;
export const CLOSE_JOIN_TIMEOUT = 4002;
export const CLOSE_ROOM_FULL = 4003;
export const CLOSE_SERVER_BUSY = 4004;
export const CLOSE_POLICY = 4008;

export interface SocketData {
  joined: boolean;
  clientId?: string;
  roomId?: string;
  lastSeen: number;
  windowStartedAt: number;
  windowCount: number;
}

/**
 * A room holds up to two seats. A seat survives a short socket loss so a
 * signaling reconnect does not tear down a healthy WebRTC media path.
 */
interface Seat {
  id: string;
  name: string;
  resumeToken: string;
  ws: ServerWebSocket<SocketData> | null;
  /** Last pairing epoch this seat was actually told about. */
  seenEpoch: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

interface Room {
  id: string;
  /** Incremented whenever the seat set changes, never on a pure resume. */
  epoch: number;
  /** Current offerer, or null while no active pair is negotiating. */
  offererId: string | null;
  seats: Map<string, Seat>;
}

type Sendable = Record<string, unknown>;

function tokensMatch(expected: string, supplied: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(supplied, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * All mutable signaling state lives here. There is deliberately no persistence:
 * rooms and their 20-second grace seats disappear with the process.
 */
export function createSignalingHub(config: AppConfig) {
  const rooms = new Map<string, Room>();
  const sockets = new Set<ServerWebSocket<SocketData>>();
  const startedAt = Date.now();

  function rawSend(ws: ServerWebSocket<SocketData>, payload: Sendable): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // A broken socket is cleaned up by close/heartbeat handling. Sending is
      // best effort and must never take down another participant's call.
    }
  }

  function sendError(
    ws: ServerWebSocket<SocketData>,
    code: string,
    message: string,
    fatal = false,
  ): void {
    rawSend(ws, { type: 'error', code, message, fatal });
  }

  function rejectAndClose(
    ws: ServerWebSocket<SocketData>,
    code: string,
    message: string,
    closeCode: number,
  ): void {
    sendError(ws, code, message, true);
    try {
      ws.close(closeCode, message.slice(0, 120));
    } catch {
      // Already closing.
    }
  }

  function peerView(seat: Seat): { id: string; name: string; online: boolean } {
    return { id: seat.id, name: seat.name, online: seat.ws !== null };
  }

  function bindSocketData(
    ws: ServerWebSocket<SocketData>,
    roomId: string,
    clientId: string,
  ): void {
    ws.data.joined = true;
    ws.data.roomId = roomId;
    ws.data.clientId = clientId;
  }

  function sendWelcome(
    ws: ServerWebSocket<SocketData>,
    room: Room,
    seat: Seat,
    resumed: boolean,
    pairChanged: boolean,
  ): void {
    rawSend(ws, {
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      roomId: room.id,
      you: { id: seat.id, name: seat.name },
      peers: [...room.seats.values()].filter((other) => other.id !== seat.id).map(peerView),
      maxParticipants: MAX_PARTICIPANTS,
      resumed,
      pairChanged,
      initiator: room.offererId === seat.id,
      epoch: room.epoch,
    });
  }

  function activePeers(room: Room, clientId: string): Seat[] {
    return [...room.seats.values()].filter(
      (other) => other.id !== clientId && other.ws !== null,
    );
  }

  /**
   * Remove a seat for good. Only active, informed peers receive peer-left;
   * an offline seat learns about the changed epoch when it resumes.
   */
  function removeSeat(room: Room, seat: Seat, reason: 'left' | 'disconnected'): void {
    if (seat.graceTimer !== null) {
      clearTimeout(seat.graceTimer);
      seat.graceTimer = null;
    }
    if (room.seats.get(seat.id) !== seat) return;
    room.seats.delete(seat.id);
    if (room.seats.size === 0) {
      rooms.delete(room.id);
      return;
    }

    room.epoch += 1;
    room.offererId = null;
    for (const other of room.seats.values()) {
      if (!other.ws) continue;
      other.seenEpoch = room.epoch;
      rawSend(other.ws, { type: 'peer-left', peerId: seat.id, reason });
    }
  }

  /**
   * Keep the seat's place while the socket is gone. The peer is told "offline"
   * but not "left"; WebRTC may continue carrying audio through this outage.
   */
  function beginGrace(ws: ServerWebSocket<SocketData>, room: Room, seat: Seat): void {
    if (seat.ws !== ws) return;
    ws.data.joined = false;
    seat.ws = null;
    if (seat.graceTimer !== null) clearTimeout(seat.graceTimer);

    const view = peerView(seat);
    for (const other of activePeers(room, seat.id)) {
      rawSend(other.ws!, { type: 'peer-state', peer: view });
    }

    seat.graceTimer = setTimeout(() => {
      seat.graceTimer = null;
      const current = rooms.get(room.id);
      if (!current || current.seats.get(seat.id) !== seat || seat.ws !== null) return;
      removeSeat(current, seat, 'disconnected');
    }, config.sessionGraceMs);
    seat.graceTimer.unref?.();
  }

  function addSeat(
    ws: ServerWebSocket<SocketData>,
    room: Room,
    message: { clientId: string; name: string; resumeToken: string },
  ): void {
    const previousSeats = [...room.seats.values()];
    const activeExisting = previousSeats.find((seat) => seat.ws !== null) ?? null;

    room.epoch += 1;
    const seat: Seat = {
      id: message.clientId,
      name: message.name,
      resumeToken: message.resumeToken,
      ws,
      seenEpoch: room.epoch,
      graceTimer: null,
    };
    room.seats.set(seat.id, seat);
    bindSocketData(ws, room.id, seat.id);

    if (activeExisting) {
      // The participant already in the room offers; the new seat answers.
      room.offererId = activeExisting.id;
      activeExisting.seenEpoch = room.epoch;
      sendWelcome(ws, room, seat, false, false);
      rawSend(activeExisting.ws!, {
        type: 'peer-joined',
        peer: peerView(seat),
        initiator: true,
      });
    } else {
      // Everyone else is offline in grace or this is a brand new room. A new
      // seat waits; whoever resumes into an active pair becomes the responder.
      room.offererId = null;
      sendWelcome(ws, room, seat, false, false);
    }
  }

  function resumeSeat(
    ws: ServerWebSocket<SocketData>,
    room: Room,
    seat: Seat,
    message: { name: string },
  ): void {
    if (seat.graceTimer !== null) {
      clearTimeout(seat.graceTimer);
      seat.graceTimer = null;
    }
    const previousWs = seat.ws;

    if (previousWs && previousWs !== ws) {
      // A reconnect can arrive before the old half-open socket times out.
      previousWs.data.joined = false;
      try {
        previousWs.close(CLOSE_REPLACED, 'Replaced by a newer connection');
      } catch {
        // Already closing.
      }
    }

    seat.ws = ws;
    bindSocketData(ws, room.id, seat.id);
    const wasOnline = previousWs !== null;
    const othersActive = activePeers(room, seat.id);
    let pairChanged = seat.seenEpoch !== room.epoch;
    if (
      !pairChanged &&
      othersActive.length > 0 &&
      (room.offererId === null || !room.seats.has(room.offererId))
    ) {
      // Both seats survived separately, but no offerer was ever chosen for
      // this pair (for example, a new participant waited while the other seat
      // was offline). This is effectively a fresh pairing.
      pairChanged = true;
    }

    if (pairChanged) {
      // Membership changed while this seat was away (someone left, their grace
      // expired, or a different peer joined). This needs a fresh negotiation,
      // so the currently active peer offers and the returning seat answers.
      seat.seenEpoch = room.epoch;
      if (othersActive.length > 0) {
        const offerer = othersActive[0]!;
        room.offererId = offerer.id;
        offerer.seenEpoch = room.epoch;
        sendWelcome(ws, room, seat, true, true);
        rawSend(offerer.ws!, {
          type: 'peer-joined',
          peer: peerView(seat),
          initiator: true,
        });
      } else {
        room.offererId = null;
        sendWelcome(ws, room, seat, true, true);
      }
      return;
    }

    // Pure resume: the pairing is unchanged. Do not send peer-joined/offer;
    // a healthy WebRTC connection must survive a signaling-only reconnect.
    sendWelcome(ws, room, seat, true, false);
    if (!wasOnline) {
      const view = peerView(seat);
      for (const other of othersActive) {
        rawSend(other.ws!, { type: 'peer-state', peer: view });
      }
    }
  }

  function join(
    ws: ServerWebSocket<SocketData>,
    message: { roomId: string; clientId: string; name: string; resumeToken: string },
  ): void {
    if (ws.data.joined) {
      sendError(ws, 'ALREADY_JOINED', 'This connection has already joined a room.');
      return;
    }

    let room = rooms.get(message.roomId);
    if (room) {
      const existing = room.seats.get(message.clientId);
      if (existing) {
        if (!tokensMatch(existing.resumeToken, message.resumeToken)) {
          rejectAndClose(
            ws,
            'INVALID_SESSION',
            'This call session could not be resumed.',
            CLOSE_POLICY,
          );
          return;
        }
        resumeSeat(ws, room, existing, message);
        return;
      }
      if (room.seats.size >= MAX_PARTICIPANTS) {
        rejectAndClose(ws, 'ROOM_FULL', 'This call already has two participants.', CLOSE_ROOM_FULL);
        return;
      }
    } else {
      if (rooms.size >= config.maxRooms) {
        rejectAndClose(
          ws,
          'SERVER_BUSY',
          'The service is at capacity. Try again shortly.',
          CLOSE_SERVER_BUSY,
        );
        return;
      }
      room = { id: message.roomId, epoch: 0, offererId: null, seats: new Map() };
      rooms.set(room.id, room);
    }

    addSeat(ws, room, message);
  }

  function located(ws: ServerWebSocket<SocketData>): { room: Room; seat: Seat } | null {
    if (!ws.data.joined || !ws.data.roomId || !ws.data.clientId) return null;
    const room = rooms.get(ws.data.roomId);
    const seat = room?.seats.get(ws.data.clientId);
    if (!room || !seat || seat.ws !== ws) return null;
    return { room, seat };
  }

  function leave(ws: ServerWebSocket<SocketData>, reason: 'left' | 'disconnected'): void {
    const where = located(ws);
    if (!where) return;
    ws.data.joined = false;
    if (reason === 'left') removeSeat(where.room, where.seat, 'left');
    else beginGrace(ws, where.room, where.seat);
  }

  function relay(ws: ServerWebSocket<SocketData>, message: Record<string, unknown>): void {
    if (!ws.data.joined || !ws.data.roomId || !ws.data.clientId) {
      rejectAndClose(ws, 'NOT_JOINED', 'Join a room before signaling.', CLOSE_POLICY);
      return;
    }
    const room = rooms.get(ws.data.roomId);
    const peer = room
      ? [...room.seats.values()].find(
          (other) => other.id !== ws.data.clientId && other.ws !== null,
        )
      : null;
    // If the peer is in grace, the in-flight signal is obsolete: the client
    // will run resume negotiation only if its media path actually needs it.
    if (!peer?.ws) return;

    if (message.type === 'signal') {
      rawSend(peer.ws, { type: 'signal', from: ws.data.clientId, signal: message.signal });
    } else if (message.type === 'restart-request') {
      rawSend(peer.ws, { type: 'restart-request', from: ws.data.clientId });
    }
  }

  const websocket = {
    open(ws: ServerWebSocket<SocketData>) {
      sockets.add(ws);
      ws.data.joined = false;
      ws.data.lastSeen = Date.now();
      ws.data.windowStartedAt = Date.now();
      ws.data.windowCount = 0;
    },

    message(ws: ServerWebSocket<SocketData>, raw: string | Buffer) {
      const now = Date.now();
      ws.data.lastSeen = now;

      if (now - ws.data.windowStartedAt > config.rateWindowMs) {
        ws.data.windowStartedAt = now;
        ws.data.windowCount = 0;
      }
      ws.data.windowCount += 1;
      if (ws.data.windowCount > config.rateMaxMessages) {
        rejectAndClose(ws, 'RATE_LIMIT', 'Too many signaling messages.', CLOSE_POLICY);
        return;
      }

      if (typeof raw !== 'string') {
        rejectAndClose(ws, 'INVALID_MESSAGE', 'Messages must be text.', CLOSE_POLICY);
        return;
      }
      if (raw.length > MAX_MESSAGE_BYTES) {
        rejectAndClose(ws, 'MESSAGE_TOO_LARGE', 'Message is too large.', CLOSE_POLICY);
        return;
      }

      const parsed = parseClientMessage(raw);
      if (!parsed.ok) {
        if (!ws.data.joined) {
          rejectAndClose(ws, parsed.code, parsed.message, CLOSE_POLICY);
        } else {
          // A malformed signal must not tear down a live call. Rate limiting
          // bounds how often a client can do this.
          sendError(ws, parsed.code, parsed.message, false);
        }
        return;
      }

      const message = parsed.value as Record<string, unknown>;
      switch (message.type) {
        case 'join':
          join(
            ws,
            message as unknown as {
              roomId: string;
              clientId: string;
              name: string;
              resumeToken: string;
            },
          );
          break;
        case 'signal':
        case 'restart-request':
          if (!ws.data.joined) {
            rejectAndClose(ws, 'NOT_JOINED', 'Join a room before signaling.', CLOSE_POLICY);
            break;
          }
          relay(ws, message);
          break;
        case 'leave':
          leave(ws, 'left');
          try {
            ws.close(1000, 'Left the call');
          } catch {
            // Already closing.
          }
          break;
        case 'pong':
          break;
      }
    },

    close(ws: ServerWebSocket<SocketData>) {
      sockets.delete(ws);
      leave(ws, 'disconnected');
    },
  };

  const heartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const ws of [...sockets]) {
      if (!ws.data.joined) {
        if (now - ws.data.lastSeen > config.joinTimeoutMs) {
          try {
            ws.close(CLOSE_JOIN_TIMEOUT, 'Join timeout');
          } catch {
            // Already closing.
          }
        }
        continue;
      }
      if (now - ws.data.lastSeen > config.clientTimeoutMs) {
        leave(ws, 'disconnected');
        try {
          ws.close(CLOSE_POLICY, 'Heartbeat timeout');
        } catch {
          // Already closing.
        }
        continue;
      }
      rawSend(ws, { type: 'ping', at: now });
    }
  }, config.heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  return {
    websocket,
    stop() {
      clearInterval(heartbeatTimer);
      for (const room of rooms.values()) {
        for (const seat of room.seats.values()) {
          if (seat.graceTimer !== null) clearTimeout(seat.graceTimer);
          seat.graceTimer = null;
        }
      }
      for (const ws of [...sockets]) {
        try {
          ws.close(1001, 'Server stopping');
        } catch {
          // Already closing.
        }
      }
    },
    stats() {
      let participants = 0;
      for (const room of rooms.values()) participants += room.seats.size;
      return {
        rooms: rooms.size,
        participants,
        sockets: sockets.size,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      };
    },
  };
}
