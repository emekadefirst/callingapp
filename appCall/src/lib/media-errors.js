/**
 * getUserMedia failures are surprisingly technical. Map them to one next step
 * the caller can actually take, without blaming them for a browser decision.
 */
export function mediaErrorMessage(error) {
  const name = typeof error?.name === 'string' ? error.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'Microphone access was blocked. Allow it for this site in your browser settings, then try again.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No microphone was found. Connect one and try again.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Your microphone is busy in another app. Close that app and try again.';
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'This microphone cannot supply audio in the requested format. Try another input device.';
    case 'AbortError':
      return 'The microphone did not start. Give it a moment and try again.';
    default:
      return 'We could not start your microphone. Check the device and browser permissions, then try again.';
  }
}

export const MEDIA_UNAVAILABLE_MESSAGE =
  'This browser cannot access the microphone here. Use a current browser on HTTPS or localhost.';
