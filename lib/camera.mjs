/**
 * Camera access shared by the side panel and the background tracker.
 *
 * Both contexts open the same device with the same constraints and have to
 * reach the same conclusion when it is missing, blocked or still busy, so the
 * request, the retry policy and the failure wording live here instead of
 * being copied into each document. The panel adds its own hints and actions
 * on top of the reported reason.
 */
const CONSTRAINTS = Object.freeze({
  video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
  audio: false
});

// These messages are part of the panel UI, so they stay identical to the ones
// the two trackers used to raise on their own.
const MESSAGES = Object.freeze({
  blocked: 'Your browser did not grant camera access',
  insecure: 'Camera access is blocked on this part of the browser',
  missing: 'No camera was found on this device.',
  busy: 'The camera is busy in another app. Close it there and try again.',
  unsupported: 'This browser context has no camera API.',
  unknown: 'Could not open the camera'
});

// A stream that was just stopped (panel handoff, pause) can keep the device
// claimed for a moment, so the first ask waits and a failure that is worth
// retrying is given a few seconds before it is reported.
const RELEASE_DELAY_MS = 300;
const RETRY_DELAY_MS = 250;
const RETRY_WINDOW_MS = 8000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const describe = (error) => (error && error.message ? error.message : String(error));

export class CameraError extends Error {
  constructor(message, { reason = 'unknown', retry = false, cause = null } = {}) {
    super(message);
    this.name = 'CameraError';
    this.reason = reason;
    this.retry = retry;
    this.cause = cause;
  }
}

export function isCameraSupported() {
  return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

// Maps what the browser said onto the reason the UI explains, and onto
// whether asking again could still succeed.
export function readCameraFailure(error) {
  switch (error && error.name) {
    case 'NotAllowedError':
      return { reason: 'blocked', retry: false };
    case 'SecurityError':
      return { reason: 'insecure', retry: false };
    case 'NotFoundError':
      return { reason: 'missing', retry: true };
    case 'NotReadableError':
      return { reason: 'busy', retry: true };
    case 'OverconstrainedError':
    case 'TypeError':
      return { reason: 'unsupported', retry: false };
    case 'AbortError':
      return { reason: 'unknown', retry: true };
    default:
      return { reason: 'unknown', retry: true };
  }
}

export function cameraFailureMessage(error) {
  const { reason } = readCameraFailure(error);
  const message = MESSAGES[reason] || MESSAGES.unknown;
  return reason === 'insecure' || reason === 'unknown' ? message + ' (' + describe(error) + ').' : message;
}

function toCameraError(error) {
  const { reason, retry } = readCameraFailure(error);
  return new CameraError(cameraFailureMessage(error), { reason, retry, cause: error });
}

// Resolves with a live stream, or rejects with a CameraError that says why
// and whether asking again is worth the wait.
export async function openCameraStream({ retry = true } = {}) {
  if (!isCameraSupported()) {
    throw new CameraError(MESSAGES.unsupported, { reason: 'unsupported' });
  }
  const started = performance.now();
  await sleep(RELEASE_DELAY_MS);
  for (;;) {
    try {
      return await navigator.mediaDevices.getUserMedia(CONSTRAINTS);
    } catch (error) {
      const failure = toCameraError(error);
      if (!retry || !failure.retry || performance.now() - started > RETRY_WINDOW_MS) throw failure;
      await sleep(RETRY_DELAY_MS);
    }
  }
}

// Points an element at the camera and starts it playing. The caller keeps the
// stream so it can stop it later; a failure leaves nothing running.
export async function attachCameraStream(element, stream) {
  element.srcObject = stream;
  try {
    await element.play();
  } catch (error) {
    releaseStream(stream);
    element.srcObject = null;
    throw new CameraError('The camera started but could not be read (' + describe(error) + ').', {
      reason: 'unknown',
      retry: true,
      cause: error
    });
  }
  return stream;
}

export function releaseStream(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}
