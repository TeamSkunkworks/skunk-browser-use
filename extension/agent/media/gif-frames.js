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

export async function decodeGifFrame(b64, maxWidth = GIF_MAX_WIDTH) {
  if (typeof createImageBitmap === 'function') {
    const bytes = bytesFromBase64(b64);
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    const natural = jpegPixelSize(bytes);
    if (!natural || natural.width <= maxWidth) return createImageBitmap(blob);
    try {
      return await createImageBitmap(blob, gifBitmapOptions(gifFrameSize(natural.width, natural.height, maxWidth)));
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
  onFrame,
} = {}) {
  if (!frames?.length) return [];
  let size = null;
  let ctx = null;
  const encoded = [];
  for (const b64 of frames) {
    let bitmap;
    try {
      bitmap = await decodeFrame(b64, maxWidth);
    } catch {
      continue;
    }
    try {
      const sourceWidth = bitmap.naturalWidth || bitmap.width;
      const sourceHeight = bitmap.naturalHeight || bitmap.height;
      size ??= gifFrameSize(sourceWidth, sourceHeight, maxWidth);
      if (!ctx) {
        const canvas = createCanvas(size.width, size.height);
        ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('frame');
      }
      const scale = Math.min(size.width / sourceWidth, size.height / sourceHeight);
      const width = Math.max(1, Math.round(sourceWidth * scale));
      const height = Math.max(1, Math.round(sourceHeight * scale));
      if (width !== size.width || height !== size.height) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, size.width, size.height);
      }
      ctx.drawImage(bitmap, Math.floor((size.width - width) / 2), Math.floor((size.height - height) / 2), width, height);
      encoded.push({
        width: size.width,
        height: size.height,
        rgba: ctx.getImageData(0, 0, size.width, size.height).data,
        delayCs: GIF_FRAME_DELAY_CS,
      });
      onFrame?.(b64);
    } finally {
      releaseFrame(bitmap);
    }
  }
  return encoded;
}
