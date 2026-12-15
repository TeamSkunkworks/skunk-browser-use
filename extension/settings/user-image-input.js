import { t } from '../shared/i18n.js';
import { USER_IMAGE_MAX_BYTES, USER_IMAGE_MAX_SIDE, isUserImageType } from './user-images.js';

function readBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const REENCODE_QUALITY = 0.9;
const SHRINK_FACTOR = 0.75;
const MAX_SHRINK_STEPS = 4;

function render(bitmap, side, outputType) {
  const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, outputType, REENCODE_QUALITY));
}

function outputTypes(inputType) {
  if (inputType === 'image/jpeg') return ['image/jpeg'];
  if (inputType === 'image/png') return ['image/png', 'image/webp'];
  return ['image/webp'];
}

async function shrink(bitmap, file) {
  const originalFits = Math.max(bitmap.width, bitmap.height) <= USER_IMAGE_MAX_SIDE && file.size <= USER_IMAGE_MAX_BYTES;
  let side = Math.min(USER_IMAGE_MAX_SIDE, Math.max(bitmap.width, bitmap.height));
  for (let step = 0; step <= MAX_SHRINK_STEPS; step += 1) {
    for (const type of outputTypes(file.type)) {
      const blob = await render(bitmap, side, type);
      if (!blob || !isUserImageType(blob.type) || blob.size > USER_IMAGE_MAX_BYTES) continue;
      if (originalFits && blob.size >= file.size) continue;
      return blob;
    }
    side = Math.round(side * SHRINK_FACTOR);
  }
  return originalFits ? file : null;
}

export async function prepareUserImage(file) {
  if (!isUserImageType(file.type)) {
    throw new Error(t('images.typeOnlyAttach'));
  }

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(t('images.unreadable'));
  }

  let blob = file;
  try {
    if (Math.max(bitmap.width, bitmap.height) > USER_IMAGE_MAX_SIDE || file.size > USER_IMAGE_MAX_BYTES) {
      blob = await shrink(bitmap, file);
    }
  } finally {
    bitmap.close();
  }

  if (!blob || !isUserImageType(blob.type) || blob.size > USER_IMAGE_MAX_BYTES) {
    throw new Error(t('images.tooLargeAttach', { mb: USER_IMAGE_MAX_BYTES / (1024 * 1024) }));
  }

  return {
    mimeType: blob.type,
    data: await readBase64(blob),
    previewUrl: URL.createObjectURL(blob),
  };
}
