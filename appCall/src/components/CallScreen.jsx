import { useEffect, useState } from 'react';
import { formatRoomCode } from '../../../shared/protocol.js';
import { PROFILES, PROFILE_ORDER } from '../lib/adaptive.js';
import { formatDuration, initials, toneFor } from '../lib/format.js';
import { Icon } from './Icon.jsx';

const PHASE_LABELS = {
  connecting: 'Connecting',
  negotiating: 'Connecting',
  waiting: 'Waiting',
  connected: 'Live',
  reconnecting: 'Reconnecting',
  failed: 'Call failed',
  ended: 'Ended',
};

const QUALITY_LABELS = {
  measuring: 'Measuring',
  excellent: 'Excellent',
  good: 'Good',
  fair: 'Fair',
  poor: 'Weak',
};

const PATH_LABELS = {
  unknown: 'Checking',
  direct: 'Peer to peer',
  relay: 'Relay',
};

function stageCopy(call, ownName) {
  if (call.phase === 'waiting') {
    if (call.peer && call.peerOnline === false) {
      return {
        kicker: 'Holding the room',
        title: `${call.peer.name} is reconnecting.`,
        body: 'Their seat is saved for a few seconds. You will connect as soon as they are back.',
      };
    }
    if (call.lastPeerLeft === 'left') {
      return {
        kicker: 'Room still open',
        title: `${call.lastPeerName} left the call.`,
        body: 'Share the link again whenever they are ready. You can also end the call and start fresh.',
      };
    }
    if (call.lastPeerLeft === 'disconnected') {
      return {
        kicker: 'Holding the room',
        title: `${call.lastPeerName} lost connection.`,
        body: 'The room stays open for them to rejoin. If they do not come back, share the link again.',
      };
    }
    return {
      kicker: 'Your room is open',
      title: 'Waiting for someone to join.',
      body: 'Send this private link. Your audio stays on this device until someone arrives.',
    };
  }
  if (call.phase === 'connecting' || call.phase === 'negotiating') {
    return {
      kicker: 'Setting up privately',
      title: call.peer ? `Connecting to ${call.peer.name}…` : 'Connecting your call…',
      body: 'Finding the shortest encrypted path between your browsers.',
    };
  }
  if (call.phase === 'reconnecting') {
    return {
      kicker: 'Keeping the call alive',
      title: call.peer ? `Reconnecting to ${call.peer.name}…` : 'Reconnecting…',
      body: 'The network slipped. We are restoring audio without ending the call.',
    };
  }
  if (!call.peerOnline && call.peer) {
    return {
      kicker: 'Audio still connected',
      title: call.peer.name,
      body: `${call.peer.name}'s signaling dropped. Your audio can keep flowing while we hold their seat.`,
    };
  }
  return {
    kicker: 'Private voice call',
    title: call.peer?.name ?? ownName,
    body: 'You are connected. Your audio is encrypted end to end.',
  };
}

function statValue(value, unit, digits = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const shown = digits > 0 ? Number(value.toFixed(digits)) : Math.round(value);
  return (
    <>
      {shown}
      <small>{unit}</small>
    </>
  );
}

export function CallScreen({
  call,
  callMeta,
  inviteUrl,
  copyState,
  onCopyInvite,
  audioRef,
  audioBlocked,
  onResumeAudio,
  onToggleMute,
  onEnd,
  onRetry,
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (call.connectedAt === null) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [call.connectedAt]);

  if (call.phase === 'failed') {
    return (
      <main className="call-layout is-failed" data-testid="call-failed" data-phase="failed">
        <section className="call-stage is-failed">
          <div className="stage-bar">
            <span className="phase-pill phase-failed">
              <span className="phase-dot" />
              Call failed
            </span>
          </div>
          <div className="failed-copy">
            <span className="failed-mark" aria-hidden="true">
              <Icon name="phoneOff" size={32} />
            </span>
            <p className="stage-kicker">We hit a hard stop</p>
            <h1>We could not keep this call open.</h1>
            <p>{call.error?.message ?? 'The call service could not complete this call.'}</p>
            <button type="button" className="button-paper" onClick={onEnd}>
              Back to home
              <span aria-hidden="true">↗</span>
            </button>
          </div>
        </section>
      </main>
    );
  }

  const copy = stageCopy(call, callMeta.name);
  const waiting = call.phase === 'waiting';
  const isLive = call.phase === 'connected';
  const reconnecting = call.phase === 'reconnecting';
  const avatarName = call.peer?.name ?? call.lastPeerName ?? callMeta.name;
  const avatarInitials = initials(avatarName);
  const elapsed =
    call.connectedAt === null ? 0 : Math.max(0, Math.floor((now - call.connectedAt) / 1000));
  const profile = PROFILES[call.profile] ?? PROFILES.balanced;
  const sample = call.sample;
  const phaseLabel = PHASE_LABELS[call.phase] ?? 'Connecting';
  const qualityLabel = QUALITY_LABELS[call.quality] ?? 'Measuring';
  const profileIndex = PROFILE_ORDER.indexOf(profile.id);
  const showQuality = Boolean(call.peer) && call.phase !== 'waiting';

  return (
    <main
      className="call-layout"
      data-testid="call-screen"
      data-phase={call.phase}
      data-peer-online={call.peer ? String(call.peerOnline) : 'none'}
    >
      <section className={`call-stage phase-${call.phase}`} aria-labelledby="stage-title">
        <div className="stage-glow stage-glow-a" aria-hidden="true" />
        <div className="stage-glow stage-glow-b" aria-hidden="true" />

        <div className="stage-bar">
          <span className={`phase-pill phase-${call.phase}`} data-testid="phase-label">
            <span className="phase-dot" aria-hidden="true" />
            {phaseLabel}
          </span>
          {call.connectedAt !== null && (
            <span className="call-timer" data-testid="call-timer">
              {formatDuration(elapsed)}
            </span>
          )}
          <span className="stage-bar-spacer" />
          {showQuality && (
            <span
              className={`quality-pill quality-${call.quality}`}
              data-testid="quality-label"
              data-quality={call.quality}
            >
              <Icon name="signal" size={15} strokeWidth={2} />
              {qualityLabel}
            </span>
          )}
        </div>

        <div className="stage-center">
          <div
            className={`avatar-wrap ${toneFor(avatarName)} ${isLive ? 'is-live' : ''} ${
              reconnecting ? 'is-reconnecting' : ''
            }`}
            aria-hidden="true"
          >
            <span className="voice-ring voice-ring-a" />
            <span className="voice-ring voice-ring-b" />
            <span className="voice-ring voice-ring-c" />
            <span className="avatar">{avatarInitials}</span>
          </div>
          <p className="stage-kicker">{copy.kicker}</p>
          <h1 id="stage-title" data-testid="stage-title">{copy.title}</h1>
          <p className="stage-body" data-testid="stage-body">{copy.body}</p>
          {call.signaling !== 'open' && !waiting && !isLive && (
            <p className="service-note">
              <span className="mini-spinner" aria-hidden="true" />
              {call.signaling === 'offline'
                ? 'You are offline. Reconnecting when the network returns.'
                : 'The call service is reconnecting. Keep this page open.'}
            </p>
          )}
        </div>

        {waiting && !call.peer && (
          <div className="invite-panel">
            <label htmlFor="invite-url">Your private invite</label>
            <div className="invite-row">
              <input
                id="invite-url"
                type="text"
                readOnly
                value={inviteUrl}
                onFocus={(event) => event.target.select()}
                aria-label="Private invite link"
              />
              <button
                type="button"
                className={`button-paper invite-copy copy-${copyState}`}
                onClick={onCopyInvite}
                data-testid="copy-invite"
              >
                <Icon name={copyState === 'copied' ? 'check' : 'copy'} size={18} />
                {copyState === 'copied'
                  ? 'Copied'
                  : copyState === 'failed'
                    ? 'Copy failed'
                    : 'Copy link'}
              </button>
            </div>
            <p className="invite-code-line">
              Room code <code data-testid="room-code">{formatRoomCode(callMeta.roomId)}</code>
            </p>
          </div>
        )}

        <div className="stage-controls">
          {reconnecting && (
            <button type="button" className="control-button control-retry" onClick={onRetry}>
              <span className="control-icon">
                <Icon name="refresh" size={21} />
              </span>
              <span>Retry now</span>
            </button>
          )}
          <button
            type="button"
            className={`control-button ${call.muted ? 'is-muted' : ''}`}
            aria-pressed={call.muted}
            onClick={onToggleMute}
            data-testid="mute-button"
          >
            <span className="control-icon">
              <Icon name={call.muted ? 'micOff' : 'mic'} size={21} />
            </span>
            <span>{call.muted ? 'Unmute' : 'Mute'}</span>
          </button>
          <button
            type="button"
            className="control-button control-end"
            onClick={onEnd}
            data-testid="end-call"
          >
            <span className="control-icon">
              <Icon name="phoneOff" size={21} />
            </span>
            <span>End call</span>
          </button>
        </div>

        {audioBlocked && (
          <button
            type="button"
            className="audio-unlock"
            onClick={onResumeAudio}
            data-testid="enable-audio"
          >
            <Icon name="volume" size={18} />
            Tap to turn on call audio
          </button>
        )}

        <audio ref={audioRef} autoPlay playsInline className="remote-audio" />
        <p className="sr-only" aria-live="polite">
          {phaseLabel}. {copy.title}
        </p>
      </section>

      <aside className="health-panel" aria-labelledby="health-title">
        <div className="health-head">
          <div>
            <p className="card-kicker health-kicker">Call health</p>
            <h2 id="health-title">Quietly adaptive.</h2>
          </div>
          <span className="health-orb" aria-hidden="true">
            <Icon name="wave" size={23} />
          </span>
        </div>

        <div className="profile-block">
          <div className="panel-row">
            <span>Voice ceiling</span>
            <strong data-testid="profile-label">{profile.label}</strong>
          </div>
          <div
            className="profile-track"
            role="img"
            aria-label={`Current voice profile: ${profile.label}, ${profile.maxBitrateKbps} kilobits per second cap`}
          >
            {PROFILE_ORDER.map((id, index) => (
              <span
                key={id}
                className={`profile-step ${index <= profileIndex ? 'is-filled' : ''} ${
                  index === profileIndex ? 'is-current' : ''
                }`}
              >
                <i />
                <small>{PROFILES[id].label}</small>
                <b>{PROFILES[id].maxBitrateKbps}</b>
              </span>
            ))}
          </div>
          <p className="panel-note">
            {profile.summary} This is a sender cap; the browser can use less at any time.
          </p>
        </div>

        <dl className="stat-grid">
          <div>
            <dt>Round trip</dt>
            <dd data-testid="rtt-value">{statValue(sample?.rttMs, ' ms')}</dd>
          </div>
          <div>
            <dt>Packet loss</dt>
            <dd data-testid="loss-value">{statValue(sample?.lossPct, '%', 1)}</dd>
          </div>
          <div>
            <dt>Jitter</dt>
            <dd data-testid="jitter-value">{statValue(sample?.jitterMs, ' ms')}</dd>
          </div>
          <div>
            <dt>Audio path</dt>
            <dd className="stat-text" data-testid="path-value">
              {PATH_LABELS[sample?.icePath ?? 'unknown']}
            </dd>
          </div>
          <div>
            <dt>Codec</dt>
            <dd className="stat-text">{sample?.codec ? sample.codec.toUpperCase() : '—'}</dd>
          </div>
          <div>
            <dt>Recoveries</dt>
            <dd data-testid="recoveries-value">{call.restartCount}</dd>
          </div>
        </dl>

        {call.peer && !call.peerOnline && (
          <p className="panel-alert">
            <span className="mini-spinner" aria-hidden="true" />
            {isLive
              ? `${call.peer.name}'s signaling dropped. Audio can keep flowing while we hold their seat.`
              : `We are holding ${call.peer.name}'s seat for a few seconds while they reconnect.`}
          </p>
        )}
        {call.signaling !== 'open' && isLive && (
          <p className="panel-alert">
            <span className="mini-spinner" aria-hidden="true" />
            Signaling is reconnecting. Your audio can keep flowing.
          </p>
        )}
        {call.signaling === 'offline' && waiting && (
          <p className="panel-alert">
            <Icon name="alert" size={16} />
            You are offline. The invite will work again when you reconnect.
          </p>
        )}

        <div className="privacy-note">
          <Icon name="shield" size={20} />
          <p>
            <strong>Private by path.</strong> Audio goes directly between browsers when the
            network allows it, encrypted end to end either way. Our signaling server never
            receives it.
          </p>
        </div>
        <p className="health-foot">Updated every 1.5 seconds. Never recorded.</p>
      </aside>
    </main>
  );
}
