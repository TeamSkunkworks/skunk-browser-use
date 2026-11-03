import { base64ByteLength } from '../user-images.js';
import { imageAttachmentsAllowed } from './exec-scope.js';

export const MODEL_SCREEN_MAX_SIDE = 1024;
export const MODEL_SCREEN_JPEG_QUALITY = 60;
export const MODEL_SCREEN_MAX_BYTES = 512 * 1024;
export const MODEL_SCREEN_MAX_FRAMES_PER_RUN = 20;

export function modelScreenAllowed({ enabled, scope, isScheduled }) {
  return enabled === true && !isScheduled && imageAttachmentsAllowed(scope);
}

export function modelScreenFrameFits(data) {
  return typeof data === 'string' && data.length > 0 && base64ByteLength(data) <= MODEL_SCREEN_MAX_BYTES;
}

export function shouldSendModelFrame({ enabled, framesSent, signature, lastSignature }) {
  if (!enabled) return false;
  if (framesSent >= MODEL_SCREEN_MAX_FRAMES_PER_RUN) return false;
  return signature !== lastSignature;
}
