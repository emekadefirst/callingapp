import { normalizeRoomCode } from '../../../shared/protocol.js';

/**
 * Build the shareable URL for a room. The invite is the room capability; there
 * are no other credentials or tracking parameters in it.
 */
export function buildInviteUrl(roomId, locationLike = globalThis.location) {
  const url = new URL(locationLike?.href ?? 'http://localhost/');
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', normalizeRoomCode(roomId));
  return url.toString();
}

export function readInviteRoom(locationLike = globalThis.location) {
  try {
    return normalizeRoomCode(new URLSearchParams(locationLike?.search ?? '').get('room') ?? '');
  } catch {
    return '';
  }
}

export function formatRoomCodeForUrl(value) {
  return normalizeRoomCode(value);
}
