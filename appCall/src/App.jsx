import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatRoomCode, normalizeName } from '../../shared/protocol.js'
import { Brand } from './components/Brand.jsx'
import { CallScreen } from './components/CallScreen.jsx'
import { Icon } from './components/Icon.jsx'
import { Lobby } from './components/Lobby.jsx'
import { useCallSession } from './call/useCallSession.js'
import { copyText } from './lib/clipboard.js'
import { buildInviteUrl, readInviteRoom } from './lib/invite.js'
import './App.css'

const NAME_STORAGE_KEY = 'appcall:name'

function storedName() {
  try {
    return normalizeName(localStorage.getItem(NAME_STORAGE_KEY) ?? '')
  } catch {
    return ''
  }
}

function App() {
  const [name, setName] = useState(storedName)
  const [inviteRoom, setInviteRoom] = useState(() => readInviteRoom())
  const [copyState, setCopyState] = useState('idle')
  const copyTimerRef = useRef(null)
  const {
    call,
    callMeta,
    starting,
    error,
    clearError,
    audioRef,
    audioBlocked,
    startCall,
    endCall,
    toggleMute,
    retryConnection,
    resumeAudio,
  } = useCallSession()

  useEffect(() => {
    try {
      if (name.trim()) localStorage.setItem(NAME_STORAGE_KEY, name)
      else localStorage.removeItem(NAME_STORAGE_KEY)
    } catch {
      // Private mode or storage policy can disable localStorage. Calls still work.
    }
  }, [name])

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    },
    [],
  )

  const inviteUrl = useMemo(
    () => (callMeta ? buildInviteUrl(callMeta.roomId) : ''),
    [callMeta],
  )

  const handleNameChange = useCallback(
    (value) => {
      setName(value)
      if (error) clearError()
    },
    [error, clearError],
  )

  const handleStart = useCallback(
    async ({ roomId, name: nextName }) => {
      const cleanName = normalizeName(nextName)
      if (!cleanName) return false
      setName(cleanName)
      const started = await startCall({ roomId, name: cleanName })
      if (started) {
        setCopyState('idle')
        setInviteRoom('')
        const url = new URL(window.location.href)
        url.search = ''
        url.hash = ''
        url.searchParams.set('room', roomId)
        window.history.replaceState(null, '', `${url.pathname}${url.search}`)
      }
      return started
    },
    [startCall],
  )

  const handleCopyInvite = useCallback(async () => {
    if (!inviteUrl) return
    const copied = await copyText(inviteUrl)
    setCopyState(copied ? 'copied' : 'failed')
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      setCopyState('idle')
    }, 2200)
  }, [inviteUrl])

  const handleEnd = useCallback(() => {
    endCall()
    setCopyState('idle')
    setInviteRoom('')
    const url = new URL(window.location.href)
    url.search = ''
    url.hash = ''
    window.history.replaceState(null, '', `${url.pathname}${url.search}`)
  }, [endCall])

  const inCall = Boolean(call && callMeta)

  return (
    <div className={`app ${inCall ? 'app-call' : 'app-lobby'}`}>
      <header className="site-header">
        <Brand />
        {inCall ? (
          <div className="room-tools">
            <span className="room-tools-label">Room</span>
            <code className="room-tools-code">{formatRoomCode(callMeta.roomId)}</code>
            <button
              type="button"
              className={`header-copy copy-${copyState}`}
              onClick={handleCopyInvite}
              aria-label="Copy private invite link"
            >
              <Icon name={copyState === 'copied' ? 'check' : 'copy'} size={16} />
              <span>
                {copyState === 'copied'
                  ? 'Copied'
                  : copyState === 'failed'
                    ? 'Copy failed'
                    : 'Copy link'}
              </span>
            </button>
          </div>
        ) : (
          <p className="header-trust">
            <Icon name="shield" size={16} />
            Private voice, straight from your browser
          </p>
        )}
      </header>

      {inCall ? (
        <CallScreen
          call={call}
          callMeta={callMeta}
          inviteUrl={inviteUrl}
          copyState={copyState}
          onCopyInvite={handleCopyInvite}
          audioRef={audioRef}
          audioBlocked={audioBlocked}
          onResumeAudio={resumeAudio}
          onToggleMute={toggleMute}
          onEnd={handleEnd}
          onRetry={retryConnection}
        />
      ) : (
        <Lobby
          initialRoom={inviteRoom}
          name={name}
          onNameChange={handleNameChange}
          onStart={handleStart}
          starting={starting}
          error={error}
          onClearError={clearError}
        />
      )}

      <footer className="site-footer">
        <span>
          appCall <i aria-hidden="true">/</i> voice, lightly
        </span>
        <span>No account. No downloads. No recordings.</span>
      </footer>
      <span className="sr-only" aria-live="polite">
        {copyState === 'copied' ? 'Invite link copied' : ''}
      </span>
      <noscript>
        <div className="noscript-note">
          appCall needs JavaScript and WebRTC for voice calls. Enable JavaScript to continue.
        </div>
      </noscript>
    </div>
  )
}

export default App
