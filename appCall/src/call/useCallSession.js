import { useCallback, useEffect, useRef, useState } from 'react';
import { CallEngine } from './CallEngine.js';
import {
  MEDIA_UNAVAILABLE_MESSAGE,
  mediaErrorMessage,
} from '../lib/media-errors.js';

function createClientId() {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID().replaceAll('-', '');
  }
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function createResumeToken() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function signalingUrlForPage() {
  const configured = import.meta.env.VITE_SIGNAL_URL;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  const protocol = globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${globalThis.location.host}/ws`;
}

/**
 * React glue around CallEngine. The engine owns the media lifecycle; this hook
 * exposes snapshots/actions and guarantees local cleanup on unmount.
 */
export function useCallSession() {
  const [call, setCall] = useState(null);
  const [callMeta, setCallMeta] = useState(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState(null);
  const [blockedStream, setBlockedStream] = useState(null);
  const engineRef = useRef(null);
  const audioRef = useRef(null);
  const aliveRef = useRef(true);
  const startingRef = useRef(false);
  const audioBlocked = Boolean(call?.remoteStream && blockedStream === call.remoteStream);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      const engine = engineRef.current;
      engineRef.current = null;
      if (engine) {
        engine.onUpdate = () => {};
        engine.stop({ leave: true });
      }
    };
  }, []);

  useEffect(() => {
    const element = audioRef.current;
    if (!element) return undefined;
    const stream = call?.remoteStream ?? null;
    if (element.srcObject !== stream) element.srcObject = stream;
    if (!stream) return undefined;
    let cancelled = false;
    element
      .play()
      .then(() => {
        if (!cancelled) {
          setBlockedStream((current) => (current === stream ? null : current));
        }
      })
      .catch(() => {
        if (!cancelled) setBlockedStream(stream);
      });
    return () => {
      cancelled = true;
    };
  }, [call?.remoteStream]);

  const startCall = useCallback(async ({ roomId, name }) => {
    if (engineRef.current || startingRef.current) return false;
    startingRef.current = true;
    setStarting(true);
    setError(null);

    if (!navigator.mediaDevices?.getUserMedia) {
      setError(MEDIA_UNAVAILABLE_MESSAGE);
      setStarting(false);
      startingRef.current = false;
      return false;
    }

    let localStream;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: { ideal: 1 },
        },
        video: false,
      });
    } catch (mediaError) {
      if (aliveRef.current) {
        setError(mediaErrorMessage(mediaError));
        setStarting(false);
      }
      startingRef.current = false;
      return false;
    }

    if (!aliveRef.current) {
      for (const track of localStream.getTracks()) track.stop();
      setStarting(false);
      startingRef.current = false;
      return false;
    }

    let engine;
    try {
      engine = new CallEngine({
        roomId,
        clientId: createClientId(),
        resumeToken: createResumeToken(),
        name,
        localStream,
        signalingUrl: signalingUrlForPage(),
        onUpdate: (snapshot) => {
          if (engineRef.current === engine) setCall(snapshot);
        },
      });
    } catch (setupError) {
      for (const track of localStream.getTracks()) track.stop();
      setError(mediaErrorMessage(setupError));
      setStarting(false);
      startingRef.current = false;
      return false;
    }

    engineRef.current = engine;
    setCall({ ...engine.state });
    setCallMeta({ roomId, name, clientId: engine.clientId });
    setStarting(false);
    startingRef.current = false;
    engine.start().catch((startupError) => {
      console.error('appCall failed during startup', startupError);
      if (engineRef.current === engine) {
        // start() handles expected failures internally. If something unexpected
        // escapes, do not leave the caller on a dead screen with a live mic.
        engine.onUpdate = () => {};
        engine.stop({ leave: false });
        engineRef.current = null;
        setCall(null);
        setCallMeta(null);
        setError('The call could not start. Check your connection and try again.');
      }
    });
    return true;
  }, []);

  const endCall = useCallback(() => {
    const engine = engineRef.current;
    engineRef.current = null;
    if (engine) {
      engine.onUpdate = () => {};
      engine.stop({ leave: true });
    }
    setCall(null);
    setCallMeta(null);
    setBlockedStream(null);
    setError(null);
  }, []);

  const toggleMute = useCallback(() => {
    engineRef.current?.toggleMute();
  }, []);

  const retryConnection = useCallback(() => {
    engineRef.current?.retryConnection();
  }, []);

  const resumeAudio = useCallback(() => {
    const element = audioRef.current;
    if (!element) return;
    element
      .play()
      .then(() => setBlockedStream(null))
      .catch(() => setBlockedStream(element.srcObject));
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return {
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
  };
}
