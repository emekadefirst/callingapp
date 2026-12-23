import { useState } from 'react';
import {
  formatRoomCode,
  generateRoomId,
  normalizeName,
  normalizeRoomCode,
  isValidRoomId,
} from '../../../shared/protocol.js';
import { Icon } from './Icon.jsx';

const PROMISES = [
  {
    index: '01',
    icon: 'leaf',
    title: 'Light by default',
    body: 'Native WebRTC voice in mono Opus. No SDKs, downloads, or media detours.',
  },
  {
    index: '02',
    icon: 'signal',
    title: 'Quietly adaptive',
    body: 'Three bitrate ceilings step down before a call drops and recover once the path clears.',
  },
  {
    index: '03',
    icon: 'refresh',
    title: 'Hard to interrupt',
    body: 'Signaling reconnects and the media path gets an ICE restart without a reload.',
  },
];

export function Lobby({
  initialRoom,
  name,
  onNameChange,
  onStart,
  starting,
  error,
  onClearError,
}) {
  const [mode, setMode] = useState(initialRoom ? 'join' : 'start');
  const [code, setCode] = useState(formatRoomCode(initialRoom));
  const [fieldError, setFieldError] = useState('');

  function pickMode(next) {
    setMode(next);
    setFieldError('');
    onClearError();
  }

  function handleCodeChange(event) {
    setCode(formatRoomCode(normalizeRoomCode(event.target.value)));
    if (fieldError) setFieldError('');
  }

  function handleNameChange(event) {
    onNameChange(event.target.value);
    if (fieldError) setFieldError('');
  }

  function handleSubmit(event) {
    event.preventDefault();
    const cleanName = normalizeName(name);
    if (!cleanName) {
      setFieldError('Add your name so the other person knows who is calling.');
      return;
    }
    if (mode === 'join') {
      const roomId = normalizeRoomCode(code);
      if (!isValidRoomId(roomId)) {
        setFieldError('Enter the full 12-character room code from your invite.');
        return;
      }
      setFieldError('');
      void onStart({ roomId, name: cleanName });
      return;
    }
    setFieldError('');
    void onStart({ roomId: generateRoomId(), name: cleanName });
  }

  const shownError = fieldError || error;
  const isJoin = mode === 'join';

  return (
    <main className="lobby">
      <section className="hero-copy" aria-labelledby="hero-title">
        <p className="eyebrow">
          <span className="eyebrow-rule" aria-hidden="true" />
          Voice that holds on
        </p>
        <h1 id="hero-title" className="hero-title">
          <span>Clear calls,</span>
          <em>even on a bad line.</em>
        </h1>
        <p className="lede">
          A private call link that starts light, spends less data, and finds its way back when
          the network slips.
        </p>

        <ul className="promise-list" aria-label="How appCall stays light and resilient">
          {PROMISES.map((promise) => (
            <li key={promise.index} className="promise">
              <span className="promise-index">{promise.index}</span>
              <span className="promise-icon" aria-hidden="true">
                <Icon name={promise.icon} size={19} />
              </span>
              <div>
                <h2>{promise.title}</h2>
                <p>{promise.body}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="call-card" aria-labelledby="call-card-title">
        <div className="card-top">
          <div>
            <p className="card-kicker">Private voice room</p>
            <h2 id="call-card-title">{isJoin ? 'Join a call.' : 'Start a call.'}</h2>
          </div>
          <span className="card-orb" aria-hidden="true">
            <Icon name="wave" size={26} strokeWidth={1.7} />
          </span>
        </div>

        <div className="mode-switch" role="group" aria-label="Choose how to enter a call">
          <button
            type="button"
            className={!isJoin ? 'is-selected' : ''}
            aria-pressed={!isJoin}
            onClick={() => pickMode('start')}
          >
            Start a call
          </button>
          <button
            type="button"
            className={isJoin ? 'is-selected' : ''}
            aria-pressed={isJoin}
            onClick={() => pickMode('join')}
          >
            Join with code
          </button>
        </div>

        <form className="call-form" onSubmit={handleSubmit} noValidate>
          <div className="field">
            <label htmlFor="caller-name">Your name</label>
            <input
              id="caller-name"
              name="name"
              type="text"
              autoComplete="nickname"
              maxLength={32}
              placeholder="What should they call you?"
              value={name}
              onChange={handleNameChange}
              aria-invalid={Boolean(shownError) && !normalizeName(name)}
              disabled={starting}
            />
          </div>

          {isJoin && (
            <div className="field field-code">
              <label htmlFor="room-code">Room code</label>
              <div className="code-input-wrap">
                <Icon name="link" size={18} />
                <input
                  id="room-code"
                  name="room"
                  type="text"
                  inputMode="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck="false"
                  maxLength={14}
                  placeholder="ABCD 2345 EFGH"
                  value={code}
                  onChange={handleCodeChange}
                  aria-invalid={
                    Boolean(fieldError) &&
                    mode === 'join' &&
                    !isValidRoomId(normalizeRoomCode(code))
                  }
                  disabled={starting}
                />
              </div>
              <p className="field-hint">
                Paste the code from your invite. Spaces and capitals do not matter.
              </p>
            </div>
          )}

          {shownError && (
            <div className="form-error" role="alert">
              <Icon name="alert" size={18} />
              <span>{shownError}</span>
            </div>
          )}

          <button type="submit" className="primary-button" disabled={starting}>
            {starting ? (
              <>
                <span className="button-spinner" aria-hidden="true" />
                Opening microphone…
              </>
            ) : (
              <>
                {isJoin ? 'Join the call' : 'Start a private call'}
                <span className="button-arrow" aria-hidden="true">↗</span>
              </>
            )}
          </button>
        </form>

        <div className="card-foot">
          <Icon name="lock" size={15} />
          <p>
            {isJoin
              ? 'Your name and room code are all you need. The microphone is requested next.'
              : 'A room link is created for you. The microphone is requested only when you continue.'}
          </p>
        </div>
      </section>
    </main>
  );
}
