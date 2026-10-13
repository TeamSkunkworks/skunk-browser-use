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

function scaleDown(bitmap, outputType) {
  const scale = Math.min(1, USER_IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, outputType, 0.92));
}

export async function prepareUserImage(file) {
  if (!isUserImageType(file.type)) {
    throw new Error('PNG, JPEG, WebP 이미지만 첨부할 수 있어요.');
  }

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (_) {
    throw new Error('이미지를 읽을 수 없어요.');
  }

  let blob = file;
  try {
    if (Math.max(bitmap.width, bitmap.height) > USER_IMAGE_MAX_SIDE || file.size > USER_IMAGE_MAX_BYTES) {
      blob = await scaleDown(bitmap, file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png');
    }
  } finally {
    bitmap.close();
  }

  if (!blob || !isUserImageType(blob.type) || blob.size > USER_IMAGE_MAX_BYTES) {
    throw new Error(`이미지는 장당 ${USER_IMAGE_MAX_BYTES / (1024 * 1024)}MB 이하만 첨부할 수 있어요.`);
  }

  return {
    mimeType: blob.type,
    data: await readBase64(blob),
    previewUrl: URL.createObjectURL(blob),
  };
}
