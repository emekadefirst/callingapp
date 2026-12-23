import {
  DEFAULT_PROFILE,
  PROFILES,
  SAMPLE_INTERVAL_MS,
  createAdaptationState,
  networkQuality,
  nextAdaptation,
} from '../lib/adaptive.js';
import { SignalingClient } from '../lib/signaling-client.js';
import { extractSample } from '../lib/telemetry.js';

const ICE_GRACE_MS = 2500;
const ICE_FAILED_GRACE_MS = 800;
const ICE_RECOVERY_BASE_MS = 2500;
const ICE_RECOVERY_MAX_MS = 15000;
const ICE_RESTART_THROTTLE_MS = 4000;
const NEGOTIATION_WATCHDOG_MS = 8000;
const ICE_FETCH_TIMEOUT_MS = 5000;

function initialState(startedAt) {
  return {
    phase: 'connecting',
    signaling: 'connecting',
    peer: null,
    peerOnline: false,
    initiator: false,
    muted: false,
    profile: DEFAULT_PROFILE,
    quality: 'measuring',
    sample: null,
    remoteStream: null,
    connectedAt: null,
    startedAt,
    everConnected: false,
    lastPeerLeft: null,
    lastPeerName: null,
    error: null,
    restartCount: 0,
  };
}

function validIceServers(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((server) => {
      if (!server || typeof server !== 'object') return false;
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      return (
        urls.length > 0 &&
        urls.length <= 8 &&
        urls.every((url) => typeof url === 'string' && url.length <= 256 && /^(stuns?|turns?):/i.test(url))
      );
    })
    .slice(0, 8)
    .map((server) => {
      const copy = { urls: server.urls };
      if (typeof server.username === 'string') copy.username = server.username;
      if (typeof server.credential === 'string') copy.credential = server.credential;
      return copy;
    });
}

function copyEncoding(encoding, maxBitrate, withDtx) {
  const next = { ...encoding, maxBitrate: maxBitrate * 1000 };
  if (withDtx) next.dtx = 'enabled';
  else delete next.dtx;
  return next;
}

/**
 * Browser call lifecycle. Nothing in this class touches React or the DOM
 * outside the browser's native WebRTC API. UI state is emitted as a fresh
 * snapshot via onUpdate.
 */
export class CallEngine {
  #started = false;
  #stopped = false;
  #fatal = false;
  #pc = null;
  #signaling = null;
  #iceServers = [];
  #pendingCandidates = [];
  #pendingIceRestart = false;
  #statsTimer = null;
  #statsBusy = false;
  #statsBaseline = null;
  #adaptation = createAdaptationState();
  #iceRecoveryTimer = null;
  #negotiationTimer = null;
  #iceRecoveryAttempts = 0;
  #lastIceRestartAt = 0;

  constructor({
    roomId,
    clientId,
    resumeToken,
    name,
    localStream,
    signalingUrl,
    onUpdate = () => {},
  }) {
    this.roomId = roomId;
    this.clientId = clientId;
    this.resumeToken = resumeToken;
    this.name = name;
    this.localStream = localStream;
    this.signalingUrl = signalingUrl;
    this.iceTransportPolicy = 'all';
    this.onUpdate = onUpdate;
    this.state = initialState(Date.now());
  }

  async start() {
    if (this.#started || this.#stopped) return;
    this.#started = true;

    // ICE configuration is fetched once per call. If it is unavailable, host
    // candidates can still connect on a LAN; restrictive networks will fail
    // over to the normal reconnect states rather than crashing the UI.
    let iceServers = [];
    try {
      const timeout = AbortSignal.timeout?.(ICE_FETCH_TIMEOUT_MS);
      const response = await fetch('/api/ice', {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: timeout,
      });
      if (response.ok) {
        const body = await response.json();
        iceServers = validIceServers(body?.iceServers);
        this.iceTransportPolicy = body?.iceTransportPolicy === 'relay' ? 'relay' : 'all';
      }
    } catch {
      iceServers = [];
    }
    if (this.#stopped) return;
    this.#iceServers = iceServers;

    try {
      this.#createPeerConnection();
    } catch {
      this.#failFatal('WEBRTC_UNAVAILABLE', 'This browser could not start a WebRTC call.');
      return;
    }

    this.#signaling = new SignalingClient({
      url: this.signalingUrl,
      roomId: this.roomId,
      clientId: this.clientId,
      resumeToken: this.resumeToken,
      name: this.name,
      onMessage: (message) => this.#handleMessage(message),
      onStateChange: (change) => this.#onSignalingState(change),
    });
    this.#signaling.connect();

    this.#statsTimer = setInterval(() => void this.#sampleStats(), SAMPLE_INTERVAL_MS);
    this.#emit();
  }

  /** End the call locally and immediately. No network round trip is required. */
  stop({ leave = true } = {}) {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#fatal = true;
    this.#clearRecoveryTimers();
    if (this.#statsTimer !== null) {
      clearInterval(this.#statsTimer);
      this.#statsTimer = null;
    }
    const signaling = this.#signaling;
    this.#signaling = null;
    try {
      signaling?.close({ leave });
    } catch {
      // Local teardown continues regardless.
    }
    this.#closePeerConnection();
    try {
      for (const track of this.localStream.getTracks()) track.stop();
    } catch {
      // The stream may already have been stopped by the browser.
    }
    this.state.phase = 'ended';
    this.state.peer = null;
    this.state.remoteStream = null;
    this.state.sample = null;
    this.#emit();
  }

  toggleMute() {
    if (this.#stopped) return this.state.muted;
    const next = !this.state.muted;
    for (const track of this.localStream.getAudioTracks()) track.enabled = !next;
    this.state.muted = next;
    this.#emit();
    return next;
  }

  /** User-initiated "try now": skip the remaining backoff for media recovery. */
  retryConnection() {
    if (this.#stopped || !this.state.peer) return;
    this.#clearRecoveryTimers();
    void this.#onIceRecoveryDue();
  }

  #emit() {
    if (!this.onUpdate) return;
    try {
      this.onUpdate({ ...this.state });
    } catch (error) {
      console.error('appCall state listener failed', error);
    }
  }

  #preferOpus(pc) {
    try {
      const transceiver = pc.getTransceivers().find((item) => item.receiver.track?.kind === 'audio');
      if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return;
      if (typeof globalThis.RTCRtpSender?.getCapabilities !== 'function') return;
      const capabilities = globalThis.RTCRtpSender.getCapabilities('audio');
      if (!capabilities?.codecs?.length) return;
      const opus = capabilities.codecs.filter((codec) => codec.mimeType.toLowerCase() === 'audio/opus');
      if (opus.length === 0) return;
      const rest = capabilities.codecs.filter((codec) => codec.mimeType.toLowerCase() !== 'audio/opus');
      transceiver.setCodecPreferences([...opus, ...rest]);
    } catch {
      // Codec preference is an optimization. The browser can still negotiate
      // its default audio codec on the same peer connection.
    }
  }

  #createPeerConnection() {
    const pc = new RTCPeerConnection({
      iceServers: this.#iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      iceCandidatePoolSize: 0,
      iceTransportPolicy: this.iceTransportPolicy,
    });
    this.#pc = pc;
    this.#pendingCandidates = [];
    this.#pendingIceRestart = false;
    this.#statsBaseline = null;
    this.#adaptation = createAdaptationState(this.state.profile);
    this.state.sample = null;
    this.state.quality = 'measuring';
    this.state.remoteStream = null;

    for (const track of this.localStream.getAudioTracks()) {
      pc.addTrack(track, this.localStream);
    }
    this.#preferOpus(pc);

    pc.onicecandidate = (event) => {
      if (this.#pc !== pc || !event.candidate) return;
      this.#signaling?.sendSignal({
        type: 'candidate',
        candidate: event.candidate.toJSON(),
      });
    };
    pc.ontrack = (event) => {
      if (this.#pc !== pc) return;
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      this.state.remoteStream = stream;
      this.#emit();
    };
    pc.onconnectionstatechange = () => {
      if (this.#pc === pc) this.#onConnectionState(pc);
    };
    pc.oniceconnectionstatechange = () => {
      if (this.#pc === pc) this.#onIceConnectionState(pc);
    };

    void this.#applySenderBitrate(pc, this.state.profile);
  }

  #closePeerConnection() {
    const pc = this.#pc;
    this.#pc = null;
    this.#pendingCandidates = [];
    this.#pendingIceRestart = false;
    this.#statsBaseline = null;
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // The browser may already have closed this connection.
      }
    }
    this.#adaptation = createAdaptationState(this.state.profile);
    this.state.remoteStream = null;
    this.state.sample = null;
    this.state.quality = 'measuring';
  }

  #resetPeerConnection() {
    this.#clearRecoveryTimers();
    this.#closePeerConnection();
    this.#createPeerConnection();
  }

  async #applySenderBitrate(pc, profile) {
    if (this.#pc !== pc) return;
    const sender = pc.getSenders().find((candidate) => candidate.track?.kind === 'audio');
    if (!sender) return;
    const maxBitrate = PROFILES[profile]?.maxBitrateKbps ?? PROFILES[DEFAULT_PROFILE].maxBitrateKbps;

    try {
      const withDtx = sender.getParameters();
      if (!withDtx.encodings?.length) return;
      withDtx.encodings = withDtx.encodings.map((encoding, index) =>
        index === 0 ? copyEncoding(encoding, maxBitrate, true) : encoding,
      );
      try {
        await sender.setParameters(withDtx);
        return;
      } catch {
        // Some browsers reject the optional DTX attribute or a mid-call cap
        // change. Try the cap alone before giving up quietly.
      }
      const capOnly = sender.getParameters();
      if (!capOnly.encodings?.length) return;
      capOnly.encodings = capOnly.encodings.map((encoding, index) =>
        index === 0 ? copyEncoding(encoding, maxBitrate, false) : encoding,
      );
      await sender.setParameters(capOnly);
    } catch {
      // The native congestion controller remains in charge. The profile label
      // is still shown as intent in diagnostics, never as measured throughput.
    }
  }

  #handleMessage(message) {
    if (!this.#started || this.#stopped) return;
    switch (message.type) {
      case 'welcome':
        this.#onWelcome(message);
        break;
      case 'peer-joined':
        this.#onPeerJoined(message);
        break;
      case 'peer-state':
        this.#onPeerState(message);
        break;
      case 'peer-left':
        this.#onPeerLeft(message);
        break;
      case 'signal':
        void this.#onSignal(message);
        break;
      case 'restart-request':
        void this.#onRestartRequest(message);
        break;
      case 'error':
        if (message.fatal) {
          this.#failFatal(message.code, message.message);
        }
        break;
      default:
        break;
    }
  }

  #onWelcome(message) {
    this.state.signaling = 'open';
    const rawPeer = message.peers[0] ?? null;
    const peer = rawPeer ? { id: rawPeer.id, name: rawPeer.name } : null;
    const peerOnline = rawPeer?.online === true;
    this.state.initiator = message.initiator === true;

    if (message.resumed && !message.pairChanged) {
      // Pure resume: keep the peer connection untouched. A healthy media path
      // must survive a signaling-only reconnect without a new offer/answer.
      if (!peer) {
        this.#clearRecoveryTimers();
        this.#closePeerConnection();
        this.state.peer = null;
        this.state.peerOnline = false;
        this.state.initiator = false;
        this.state.lastPeerLeft = null;
        this.state.lastPeerName = null;
        this.state.phase = 'waiting';
        this.#emit();
        return;
      }
      if (this.state.peer && this.state.peer.id !== peer.id) {
        this.#adoptNewPeer(peer, peerOnline, this.state.initiator);
        return;
      }
      this.state.peer = peer;
      this.state.peerOnline = peerOnline;
      this.state.lastPeerLeft = null;
      this.state.lastPeerName = null;
      if (!this.#isMediaConnected()) {
        if (peerOnline) {
          this.state.phase = this.state.everConnected ? 'reconnecting' : 'connecting';
        } else {
          this.state.phase = this.state.everConnected ? 'reconnecting' : 'waiting';
        }
      }
      this.#emit();
      if (peerOnline) this.#ensureMediaAfterResume();
      return;
    }

    if (peer) {
      this.#adoptNewPeer(peer, peerOnline, this.state.initiator);
      return;
    }

    // A fresh seat, or a resume whose pairing changed while every other seat
    // left. Any old media belongs to a pairing that no longer exists.
    this.#clearRecoveryTimers();
    this.#closePeerConnection();
    this.state.peer = null;
    this.state.peerOnline = false;
    this.state.initiator = false;
    this.state.lastPeerLeft = null;
    this.state.lastPeerName = null;
    this.state.profile = DEFAULT_PROFILE;
    this.state.phase = 'waiting';
    this.#emit();
  }

  #adoptNewPeer(peer, peerOnline, initiator) {
    this.state.peer = { id: peer.id, name: peer.name };
    this.state.peerOnline = peerOnline === true;
    this.state.initiator = initiator === true;
    this.state.lastPeerLeft = null;
    this.state.lastPeerName = null;
    this.state.profile = DEFAULT_PROFILE;
    this.state.phase = this.state.peerOnline ? 'connecting' : 'waiting';
    this.#iceRecoveryAttempts = 0;
    this.#lastIceRestartAt = 0;
    this.#pendingIceRestart = false;

    try {
      this.#resetPeerConnection();
    } catch {
      this.#failFatal('WEBRTC_UNAVAILABLE', 'This browser could not renew the call connection.');
      return;
    }
    this.#emit();
    if (this.state.peerOnline && this.state.initiator) {
      void this.#makeOffer({ reset: true });
    }
  }

  #onPeerJoined(message) {
    this.#adoptNewPeer(message.peer, true, message.initiator === true);
  }

  #onPeerState(message) {
    if (!this.state.peer || message.peer.id !== this.state.peer.id) return;
    const online = message.peer.online === true;
    this.state.peer = { id: message.peer.id, name: message.peer.name };
    this.state.peerOnline = online;

    if (!online) {
      if (
        !this.#isMediaConnected() &&
        this.state.phase !== 'waiting' &&
        this.state.phase !== 'failed'
      ) {
        this.state.phase = 'reconnecting';
      }
      this.#emit();
      return;
    }

    this.state.lastPeerLeft = null;
    this.state.lastPeerName = null;
    if (!this.#isMediaConnected()) {
      if (this.state.everConnected) this.state.phase = 'reconnecting';
      else if (this.state.phase === 'waiting') this.state.phase = 'connecting';
    }
    this.#emit();
    this.#ensureMediaAfterResume();
  }

  /**
   * After a pure resume the media stack may still be healthy, in which case
   * this is a no-op. If it is not, the designated offerer does an in-place ICE
   * restart; the other seat prompts the offerer. Neither path replaces a peer
   * connection just because signaling blinked.
   */
  #ensureMediaAfterResume() {
    if (
      this.#stopped ||
      this.state.signaling !== 'open' ||
      !this.state.peer ||
      !this.state.peerOnline ||
      !this.#pc ||
      this.#isMediaConnected()
    ) {
      return;
    }

    if (this.state.initiator) {
      if (this.#pc.signalingState === 'stable') void this.#restartIce();
      else this.#pendingIceRestart = true;
    } else if (this.#signaling?.requestIceRestart()) {
      this.state.restartCount += 1;
    }
    this.#scheduleIceRecovery(ICE_RECOVERY_BASE_MS);
    this.#emit();
  }

  #onPeerLeft(message) {
    if (!this.state.peer || message.peerId !== this.state.peer.id) return;
    this.#clearRecoveryTimers();
    this.state.lastPeerName = this.state.peer.name;
    this.state.lastPeerLeft = message.reason;
    this.state.peer = null;
    this.state.peerOnline = false;
    this.state.initiator = false;
    this.#closePeerConnection();
    this.state.phase = 'waiting';
    this.#emit();
  }

  #onSignalingState(change) {
    if (this.#stopped) return;
    this.state.signaling = change.status;
    if (change.status === 'reconnecting' || change.status === 'offline') {
      if (
        this.state.peer &&
        !this.#isMediaConnected() &&
        this.state.phase !== 'waiting' &&
        this.state.phase !== 'failed'
      ) {
        this.state.phase = 'reconnecting';
      }
      // If media is still connected, keep showing the call as connected: the
      // conversation is live even though the signaling socket is reconnecting.
    }
    this.#emit();
  }

  async #onSignal(message) {
    if (!this.state.peer || message.from !== this.state.peer.id) return;
    const signal = message.signal;
    if (signal.type === 'offer') {
      await this.#handleOffer(signal);
    } else if (signal.type === 'answer') {
      await this.#handleAnswer(signal);
    } else if (signal.type === 'candidate') {
      await this.#handleCandidate(signal.candidate);
    }
  }

  async #handleOffer(signal) {
    if (
      signal.reset === true &&
      (this.#pc?.remoteDescription || this.#pc?.localDescription)
    ) {
      try {
        this.#resetPeerConnection();
      } catch {
        this.#failFatal('WEBRTC_UNAVAILABLE', 'This browser could not renew the call connection.');
        return;
      }
      this.state.phase = 'connecting';
      this.#emit();
    }
    const pc = this.#pc;
    if (!pc) return;

    try {
      // The server gives one side the offerer role, so glare should not occur.
      // If a peer reconnects quickly anyway, act as the polite peer and roll
      // back our unacknowledged local offer before accepting theirs.
      if (pc.signalingState === 'have-local-offer') {
        await pc.setLocalDescription({ type: 'rollback' });
        if (pc !== this.#pc) return;
      } else if (pc.signalingState !== 'stable' && pc.signalingState !== 'have-remote-offer') {
        return;
      }
      this.#clearNegotiationWatchdog();
      await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
      if (pc !== this.#pc) return;
      await this.#flushCandidates(pc);
      if (pc !== this.#pc) return;
      const answer = await pc.createAnswer();
      if (pc !== this.#pc) return;
      await pc.setLocalDescription(answer);
      if (pc !== this.#pc) return;
      const sent = this.#signaling?.sendSignal({ type: 'answer', sdp: pc.localDescription.sdp });
      if (sent && !this.#isMediaConnected()) this.#armNegotiationWatchdog(pc);
    } catch {
      if (pc === this.#pc) this.#markUnhealthy(pc, false);
    }
  }

  async #handleAnswer(signal) {
    const pc = this.#pc;
    if (!pc || pc.signalingState !== 'have-local-offer') return;
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
      if (pc !== this.#pc) return;
      await this.#flushCandidates(pc);
      if (pc !== this.#pc) return;
      if (this.#pendingIceRestart) {
        this.#pendingIceRestart = false;
        void this.#makeOffer({ iceRestart: true });
      }
    } catch {
      if (pc === this.#pc) this.#markUnhealthy(pc, false);
    }
  }

  async #handleCandidate(candidate) {
    const pc = this.#pc;
    if (!pc || !this.state.peer) return;
    if (!pc.remoteDescription) {
      this.#pendingCandidates.push(candidate);
      return;
    }
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // A candidate can become obsolete when ICE restarts or a peer resets.
      // It is harmless to drop it; connectivity checks will cover the rest.
    }
  }

  async #flushCandidates(pc) {
    if (this.#pendingCandidates.length === 0) return;
    const queued = this.#pendingCandidates;
    this.#pendingCandidates = [];
    for (const candidate of queued) {
      if (pc !== this.#pc) return;
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // See #handleCandidate: early/obsolete candidates are best effort.
      }
    }
  }

  async #makeOffer({ reset = false, iceRestart = false } = {}) {
    const pc = this.#pc;
    if (!pc || !this.state.peer || this.#stopped) return false;
    if (pc.signalingState !== 'stable') {
      if (iceRestart) this.#pendingIceRestart = true;
      return false;
    }
    try {
      const offer = await pc.createOffer({ iceRestart });
      if (pc !== this.#pc) return false;
      await pc.setLocalDescription(offer);
      if (pc !== this.#pc) return false;
      const signal = { type: 'offer', sdp: pc.localDescription.sdp };
      if (reset) signal.reset = true;
      const sent = this.#signaling?.sendSignal(signal) === true;
      if (sent && !this.#isMediaConnected()) this.#armNegotiationWatchdog(pc);
      return sent;
    } catch {
      if (pc === this.#pc) this.#markUnhealthy(pc, false);
      return false;
    }
  }

  async #restartIce() {
    const pc = this.#pc;
    if (!pc || pc !== this.#pc || !this.state.initiator) return false;
    if (Date.now() - this.#lastIceRestartAt < ICE_RESTART_THROTTLE_MS) return false;
    if (pc.signalingState !== 'stable') return false;
    this.#lastIceRestartAt = Date.now();
    return this.#makeOffer({ iceRestart: true });
  }

  async #onRestartRequest(message) {
    if (!this.state.peer || message.from !== this.state.peer.id || !this.state.initiator) return;
    const restarted = await this.#restartIce();
    if (restarted) {
      this.state.restartCount += 1;
      this.#emit();
    }
  }

  #onConnectionState(pc) {
    if (pc !== this.#pc) return;
    switch (pc.connectionState) {
      case 'connected':
        this.#markConnected(pc);
        break;
      case 'disconnected':
        this.#markUnhealthy(pc, false);
        break;
      case 'failed':
        this.#markUnhealthy(pc, true);
        break;
      case 'connecting':
      case 'new':
        // ICE can report connected a beat before DTLS brings connectionState
        // from 'connecting' to 'connected'. Do not regress the label in that
        // gap; disconnected/failed below are the real recovery triggers.
        break;
      default:
        break;
    }
  }

  #onIceConnectionState(pc) {
    if (pc !== this.#pc) return;
    if (pc.iceConnectionState === 'failed') this.#markUnhealthy(pc, true);
    else if (pc.iceConnectionState === 'disconnected') this.#markUnhealthy(pc, false);
    else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      if (
        this.state.peer &&
        (pc.connectionState === 'connected' || typeof pc.connectionState !== 'string')
      ) {
        this.#markConnected(pc);
      }
    }
  }

  #markConnected(pc) {
    if (pc !== this.#pc || !this.state.peer) return;
    const changed =
      this.state.phase !== 'connected' ||
      this.state.connectedAt === null ||
      !this.state.everConnected;
    this.#clearRecoveryTimers();
    this.#iceRecoveryAttempts = 0;
    this.state.phase = 'connected';
    this.state.everConnected = true;
    if (this.state.connectedAt === null) this.state.connectedAt = Date.now();
    void this.#applySenderBitrate(pc, this.state.profile);
    if (changed) this.#emit();
  }

  #markUnhealthy(pc, failed) {
    if (pc !== this.#pc || !this.state.peer || this.#stopped) return;
    if (this.state.phase !== 'reconnecting') {
      this.state.phase = 'reconnecting';
      this.#emit();
    }
    this.#scheduleIceRecovery(failed ? ICE_FAILED_GRACE_MS : ICE_GRACE_MS);
  }

  #scheduleIceRecovery(delayMs) {
    if (this.#iceRecoveryTimer !== null || this.#stopped || !this.state.peer) return;
    this.#iceRecoveryTimer = setTimeout(() => {
      this.#iceRecoveryTimer = null;
      void this.#onIceRecoveryDue();
    }, delayMs);
  }

  async #onIceRecoveryDue() {
    if (this.#stopped || !this.#pc || !this.state.peer) return;
    const pc = this.#pc;
    if (this.#isMediaConnected()) return;

    this.#iceRecoveryAttempts += 1;
    if (this.state.signaling === 'open') {
      if (this.state.initiator) {
        const restarted = await this.#restartIce();
        if (restarted) {
          this.state.restartCount += 1;
        }
      } else {
        const requested = this.#signaling?.requestIceRestart() === true;
        if (requested) this.state.restartCount += 1;
      }
    }

    if (this.state.phase !== 'reconnecting') this.state.phase = 'reconnecting';
    this.#emit();
    if (this.#pc === pc && this.state.peer && !this.#isMediaConnected()) {
      const delay = Math.min(
        ICE_RECOVERY_MAX_MS,
        ICE_RECOVERY_BASE_MS * 2 ** Math.min(Math.max(0, this.#iceRecoveryAttempts - 1), 3),
      );
      this.#scheduleIceRecovery(delay);
    }
  }

  #armNegotiationWatchdog(pc) {
    this.#clearNegotiationWatchdog();
    this.#negotiationTimer = setTimeout(() => {
      this.#negotiationTimer = null;
      if (pc === this.#pc && this.state.peer && !this.#isMediaConnected()) {
        this.#markUnhealthy(pc, false);
      }
    }, NEGOTIATION_WATCHDOG_MS);
  }

  #clearNegotiationWatchdog() {
    if (this.#negotiationTimer !== null) {
      clearTimeout(this.#negotiationTimer);
      this.#negotiationTimer = null;
    }
  }

  #clearRecoveryTimers() {
    if (this.#iceRecoveryTimer !== null) {
      clearTimeout(this.#iceRecoveryTimer);
      this.#iceRecoveryTimer = null;
    }
    this.#clearNegotiationWatchdog();
  }

  #isMediaConnected() {
    return this.#pc?.connectionState === 'connected';
  }

  async #sampleStats() {
    if (this.#statsBusy || this.#stopped) return;
    const pc = this.#pc;
    if (!pc || !this.state.peer || !pc.remoteDescription) return;
    this.#statsBusy = true;
    try {
      const report = await pc.getStats();
      if (pc !== this.#pc || this.#stopped) return;
      const { sample, baseline } = extractSample(report, this.#statsBaseline, Date.now());
      this.#statsBaseline = baseline;
      this.state.sample = sample;
      this.state.quality = networkQuality(sample);

      if (this.#isMediaConnected()) {
        const result = nextAdaptation(this.#adaptation, sample);
        this.#adaptation = result.state;
        if (result.changed) {
          this.state.profile = result.state.profile;
          void this.#applySenderBitrate(pc, this.state.profile);
        }
      }
      this.#emit();
    } catch {
      // getStats can reject while a connection is being replaced. The next
      // interval (and the normal recovery path) will pick up from there.
    } finally {
      this.#statsBusy = false;
    }
  }

  #failFatal(code, message) {
    if (this.#stopped || this.#fatal) return;
    this.#fatal = true;
    this.#clearRecoveryTimers();
    if (this.#statsTimer !== null) {
      clearInterval(this.#statsTimer);
      this.#statsTimer = null;
    }
    const signaling = this.#signaling;
    this.#signaling = null;
    try {
      signaling?.close({ leave: false });
    } catch {
      // Continue to local cleanup.
    }
    this.#closePeerConnection();
    try {
      for (const track of this.localStream.getTracks()) track.stop();
    } catch {
      // Tracks may already be gone.
    }
    this.state.phase = 'failed';
    this.state.signaling = 'closed';
    this.state.error = { code, message, recoverable: false };
    this.state.peer = null;
    this.#emit();
  }
}

export { validIceServers };
