import { parseServerMessage } from '../../../shared/protocol.js';

export const RECONNECT_BASE_MS = 500;
export const RECONNECT_MAX_MS = 8000;
export const RECONNECT_JITTER_MS = 250;
export const HEARTBEAT_WATCHDOG_MS = 70_000;

/** Capped exponential backoff plus a little jitter so reconnecting tabs spread out. */
export function reconnectDelay(attempt, random = Math.random()) {
  const safeAttempt = Number.isFinite(attempt) ? Math.floor(attempt) : 0;
  const exponent = Math.min(Math.max(0, safeAttempt), 8);
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** exponent);
  const safeRandom = Number.isFinite(random) ? random : 0;
  const boundedRandom = Math.min(0.999999, Math.max(0, safeRandom));
  return Math.round(base + boundedRandom * RECONNECT_JITTER_MS);
}

/**
 * One WebSocket to the signaling service. It owns admission, pongs, reconnect
 * backoff, and liveness; it has no knowledge of WebRTC or UI.
 */
export class SignalingClient {
  #ws = null;
  #closedByUser = false;
  #fatal = false;
  #attempt = 0;
  #reconnectTimer = null;
  #watchdogTimer = null;
  #lastMessageAt = 0;
  #networkListenersAttached = false;
  #started = false;

  constructor({ url, roomId, clientId, resumeToken, name, onMessage, onStateChange = () => {} }) {
    this.url = url;
    this.roomId = roomId;
    this.clientId = clientId;
    this.resumeToken = resumeToken;
    this.name = name;
    this.onMessage = onMessage;
    this.onStateChange = onStateChange;
    this.onOnline = this.#handleOnline.bind(this);
    this.onOffline = this.#handleOffline.bind(this);
  }

  connect() {
    if (this.#started) return;
    this.#started = true;
    this.#attachNetworkListeners();
    this.#watchdogTimer = setInterval(() => {
      const ws = this.#ws;
      if (ws && ws.readyState === 1 && Date.now() - this.#lastMessageAt > HEARTBEAT_WATCHDOG_MS) {
        // A browser can leave a dead TCP socket in OPEN for a long time. Closing
        // it here drives the same onclose -> reconnect path as a normal drop.
        try {
          ws.close(4000, 'Signaling heartbeat timeout');
        } catch {
          // The close event will follow if it can; otherwise the next tick retries.
        }
      }
    }, 5000);
    this.#setState(this.#isOffline() ? 'offline' : 'connecting');
    if (this.#isOffline()) {
      // Wait for the browser's online event instead of spinning while offline.
      return;
    }
    this.#openSocket();
  }

  /** Best-effort send. Returns false when there is no open socket. */
  send(payload) {
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  sendSignal(signal) {
    return this.send({ type: 'signal', signal });
  }

  requestIceRestart() {
    return this.send({ type: 'restart-request' });
  }

  close({ leave = false } = {}) {
    if (this.#closedByUser) return;
    this.#closedByUser = true;
    this.#clearReconnectTimer();
    this.#detachNetworkListeners();
    if (this.#watchdogTimer !== null) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = null;
    }
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (leave && ws.readyState === 1) ws.send(JSON.stringify({ type: 'leave' }));
        ws.close(leave ? 1000 : 1000, leave ? 'Left the call' : 'Call ended');
      } catch {
        // Closing is still local and immediate even if the socket is already gone.
      }
    }
    this.#setState('closed');
  }

  #isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  #setState(status, extra = {}) {
    try {
      this.onStateChange({ status, ...extra });
    } catch {
      // UI callbacks must never break the transport lifecycle.
    }
  }

  #deliver(message) {
    try {
      this.onMessage(message);
    } catch (error) {
      // An exception in one handler should not silently kill reconnection.
      // Surface it as a recoverable callback failure for the console.
      console.error('appCall signaling message handler failed', error);
    }
  }

  #openSocket() {
    if (this.#closedByUser || this.#fatal || this.#isOffline()) return;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    this.#lastMessageAt = Date.now();

    ws.onopen = () => {
      if (this.#ws !== ws) return;
      this.#lastMessageAt = Date.now();
      try {
        ws.send(
          JSON.stringify({
            type: 'join',
            roomId: this.roomId,
            clientId: this.clientId,
            resumeToken: this.resumeToken,
            name: this.name,
          }),
        );
      } catch {
        this.#loseSocket(ws);
      }
    };

    ws.onmessage = (event) => {
      if (this.#ws !== ws) return;
      this.#lastMessageAt = Date.now();
      const message = parseServerMessage(String(event.data));
      if (!message) {
        this.#fatalError(
          'PROTOCOL_ERROR',
          'The call service returned an unexpected response. Please reload and try again.',
        );
        return;
      }
      if (message.type === 'ping') {
        this.send({ type: 'pong' });
        return;
      }
      if (message.type === 'error' && message.fatal) {
        this.#fatal = true;
        this.#deliver(message);
        this.close({ leave: false });
        return;
      }
      if (message.type === 'welcome') {
        this.#attempt = 0;
        this.#setState('open');
      }
      this.#deliver(message);
    };

    ws.onerror = () => {
      // Browsers do not expose a useful error here. onclose follows and carries
      // the recovery logic; keeping this handler avoids noisy unhandled errors.
    };

    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      if (this.#closedByUser || this.#fatal) return;
      this.#scheduleReconnect();
    };
  }

  #fatalError(code, message) {
    if (this.#fatal) return;
    this.#fatal = true;
    this.#deliver({ type: 'error', code, message, fatal: true });
    this.close({ leave: false });
  }

  #loseSocket(ws) {
    if (this.#ws !== ws) return;
    this.#ws = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close(4000, 'Signaling send failed');
    } catch {
      // Nothing else to clean up.
    }
    if (!this.#closedByUser && !this.#fatal) this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    if (this.#closedByUser || this.#fatal || this.#reconnectTimer !== null) return;
    if (this.#isOffline()) {
      this.#setState('offline');
      return;
    }
    const delayMs = reconnectDelay(this.#attempt);
    const attempt = this.#attempt + 1;
    this.#attempt = attempt;
    this.#setState('reconnecting', { attempt, delayMs });
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#openSocket();
    }, delayMs);
  }

  #clearReconnectTimer() {
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #handleOffline() {
    if (this.#closedByUser || this.#fatal) return;
    this.#clearReconnectTimer();
    this.#setState('offline');
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close(1000, 'Browser went offline');
      } catch {
        // The browser is already tearing sockets down.
      }
    }
  }

  #handleOnline() {
    if (this.#closedByUser || this.#fatal) return;
    if (this.#ws) return;
    this.#clearReconnectTimer();
    this.#setState('reconnecting', { attempt: this.#attempt, delayMs: 0 });
    this.#openSocket();
  }

  #attachNetworkListeners() {
    if (this.#networkListenersAttached || typeof window === 'undefined') return;
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    this.#networkListenersAttached = true;
  }

  #detachNetworkListeners() {
    if (!this.#networkListenersAttached || typeof window === 'undefined') return;
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    this.#networkListenersAttached = false;
  }
}
