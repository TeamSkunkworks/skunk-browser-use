import { t } from '../shared/i18n.js';

export const USER_IMAGE_MAX_COUNT = 4;
export const USER_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const USER_IMAGE_MAX_SIDE = 2048;

const EXTENSIONS_BY_TYPE = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
});

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function isUserImageType(mimeType) {
  return Object.hasOwn(EXTENSIONS_BY_TYPE, mimeType);
}

export function base64ByteLength(data) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

export function normalizeUserImages(raw) {
  if (raw === undefined || raw === null) return { ok: true, images: [] };
  if (!Array.isArray(raw)) return { ok: false, error: t('images.invalidFormat') };
  if (raw.length > USER_IMAGE_MAX_COUNT) {
    return { ok: false, error: t('images.tooMany', { max: USER_IMAGE_MAX_COUNT }) };
  }
  for (const image of raw) {
    const valid = image
      && isUserImageType(image.mimeType)
      && typeof image.data === 'string'
      && image.data.length > 0
      && image.data.length % 4 === 0
      && BASE64_PATTERN.test(image.data);
    if (!valid) return { ok: false, error: t('images.typeOnlySend') };
    if (base64ByteLength(image.data) > USER_IMAGE_MAX_BYTES) {
      return { ok: false, error: t('images.tooLargeSend', { mb: USER_IMAGE_MAX_BYTES / (1024 * 1024) }) };
    }
  }
  return { ok: true, images: raw.map(({ mimeType, data }) => ({ mimeType, data })) };
}

export function userImageFileNames(images) {
  return images.map((image, index) => `user-image-${index + 1}.${EXTENSIONS_BY_TYPE[image.mimeType]}`);
}
