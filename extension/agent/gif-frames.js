export const GIF_MAX_FRAMES = 30;
export const GIF_MAX_WIDTH = 320;
export const GIF_FRAME_DELAY_CS = 40;

export function gifFrameSize(width, height, maxWidth = GIF_MAX_WIDTH) {
  const scale = Math.min(1, maxWidth / Math.max(1, width));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function gifBitmapOptions(size) {
  if (!size) return undefined;
  return {
    resizeWidth: size.width,
    resizeHeight: size.height,
    resizeQuality: 'low',
  };
}

export function bytesFromBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 255;
  return bytes;
}

function isSofMarker(marker) {
  return (marker >= 0xc0 && marker <= 0xc3)
    || (marker >= 0xc5 && marker <= 0xc7)
    || (marker >= 0xc9 && marker <= 0xcb)
    || (marker >= 0xcd && marker <= 0xcf);
}

export function jpegPixelSize(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    while (i < bytes.length && bytes[i] === 0xff) i += 1;
    if (i >= bytes.length) return null;
    const marker = bytes[i];
    i += 1;
    if (marker === 0x00 || marker === 0xda || marker === 0xd9) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 1 >= bytes.length) return null;
    const len = (bytes[i] << 8) | bytes[i + 1];
    if (len < 2 || i + len > bytes.length) return null;
    if (isSofMarker(marker)) {
      if (len < 7) return null;
      const height = (bytes[i + 3] << 8) | bytes[i + 4];
      const width = (bytes[i + 5] << 8) | bytes[i + 6];
      if (!width || !height) return null;
      return { width, height };
    }
    i += len;
  }
  return null;
}

export function jpegFrameSize(b64, maxWidth = GIF_MAX_WIDTH) {
  try {
    const natural = jpegPixelSize(bytesFromBase64(b64));
    if (!natural) return null;
    return gifFrameSize(natural.width, natural.height, maxWidth);
  } catch {
    return null;
  }
}

export function releaseBitmap(bitmap) {
  if (!bitmap) return;
  if (typeof bitmap.close === 'function') {
    bitmap.close();
    return;
  }
  if (typeof bitmap.src === 'string') bitmap.src = '';
}

function loadDataImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('frame'));
    img.src = src;
  });
}

export async function decodeGifFrame(b64, size) {
  if (typeof createImageBitmap === 'function') {
    const blob = new Blob([bytesFromBase64(b64)], { type: 'image/jpeg' });
    const options = gifBitmapOptions(size);
    if (!options) return createImageBitmap(blob);
    try {
      return await createImageBitmap(blob, options);
    } catch {
      return createImageBitmap(blob);
    }
  }
  return loadDataImage(`data:image/jpeg;base64,${b64}`);
}

function createGifCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export async function rasterizeGifFrames(frames, {
  maxWidth = GIF_MAX_WIDTH,
  decodeFrame = decodeGifFrame,
  createCanvas = createGifCanvas,
  releaseFrame = releaseBitmap,
} = {}) {
  if (!frames?.length) return [];
  let size = jpegFrameSize(frames[0], maxWidth);
  let ctx = null;
  const encoded = [];
  for (let i = 0; i < frames.length; i++) {
    let b64 = frames[i];
    frames[i] = '';
    let bitmap = null;
    try {
      bitmap = await decodeFrame(b64, size);
      b64 = '';
      if (!size) size = gifFrameSize(bitmap.width, bitmap.height, maxWidth);
      if (!ctx) {
        const canvas = createCanvas(size.width, size.height);
        ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('frame');
      }
      ctx.drawImage(bitmap, 0, 0, size.width, size.height);
      encoded.push({
        width: size.width,
        height: size.height,
        rgba: new Uint8ClampedArray(ctx.getImageData(0, 0, size.width, size.height).data),
        delayCs: GIF_FRAME_DELAY_CS,
      });
    } finally {
      b64 = '';
      if (bitmap) releaseFrame(bitmap);
    }
  }
  return encoded;
}
