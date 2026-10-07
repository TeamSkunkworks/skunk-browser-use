/**
 * Small GIF89a encoder. Frames are RGBA bytes already scaled by the caller.
 * Colors are quantized to a fixed 256-color table so the side panel can
 * record a run without another package.
 */

function u16(n) {
  const v = n & 0xffff;
  return [v & 255, (v >> 8) & 255];
}

function quantize(r, g, b) {
  const ri = (r & 255) >> 5;
  const gi = (g & 255) >> 5;
  const bi = (b & 255) >> 6;
  return (ri << 5) | (gi << 2) | bi;
}

function palette256() {
  const pal = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const ri = (i >> 5) & 7;
    const gi = (i >> 2) & 7;
    const bi = i & 3;
    pal[i * 3] = ri * 36;
    pal[i * 3 + 1] = gi * 36;
    pal[i * 3 + 2] = bi * 85;
  }
  return pal;
}

export function lzwEncode(indices, minCodeSize) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let dict = new Map();
  const bytes = [];
  let acc = 0;
  let nbits = 0;

  function write(code) {
    acc |= code << nbits;
    nbits += codeSize;
    while (nbits >= 8) {
      bytes.push(acc & 255);
      acc >>>= 8;
      nbits -= 8;
    }
  }

  function reset() {
    dict = new Map();
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
  }

  write(clearCode);
  if (!indices.length) {
    write(eoiCode);
    if (nbits) bytes.push(acc & 255);
    return bytes;
  }

  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const b = indices[i];
    const key = (prefix << 8) | b;
    const found = dict.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    write(prefix);
    if (nextCode < 4096) {
      dict.set(key, nextCode);
      nextCode += 1;
      if (nextCode === (1 << codeSize) && codeSize < 12) codeSize += 1;
    } else {
      write(clearCode);
      reset();
    }
    prefix = b;
  }
  write(prefix);
  write(eoiCode);
  if (nbits) bytes.push(acc & 255);
  return bytes;
}

function packBlocks(minCodeSize, lzwBytes) {
  const out = [minCodeSize];
  for (let i = 0; i < lzwBytes.length; i += 255) {
    const n = Math.min(255, lzwBytes.length - i);
    out.push(n);
    for (let j = 0; j < n; j++) out.push(lzwBytes[i + j]);
  }
  out.push(0);
  return out;
}

/**
 * @param {{ width: number, height: number, rgba: Uint8Array | Uint8ClampedArray, delayCs?: number }[]} frames
 * @param {{ delayCs?: number }} [opts]
 * @returns {Uint8Array}
 */
export function encodeGif(frames, { delayCs = 20 } = {}) {
  if (!frames?.length) throw new Error('no frames');
  const width = frames[0].width | 0;
  const height = frames[0].height | 0;
  if (width < 1 || height < 1) throw new Error('bad frame size');
  const pal = palette256();
  const out = [];
  const push = (...xs) => {
    for (const x of xs) out.push(x & 255);
  };

  push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
  push(...u16(width), ...u16(height));
  push(0xf7, 0x00, 0x00);
  for (let i = 0; i < pal.length; i++) push(pal[i]);

  push(0x21, 0xff, 0x0b);
  for (const ch of 'NETSCAPE2.0') push(ch.charCodeAt(0));
  push(0x03, 0x01, 0x00, 0x00, 0x00);

  for (const frame of frames) {
    if ((frame.width | 0) !== width || (frame.height | 0) !== height) {
      throw new Error('frame size mismatch');
    }
    const indices = new Uint8Array(width * height);
    const data = frame.rgba;
    for (let p = 0, q = 0; p < indices.length; p++, q += 4) {
      indices[p] = quantize(data[q] || 0, data[q + 1] || 0, data[q + 2] || 0);
    }
    const delay = frame.delayCs ?? delayCs;
    push(0x21, 0xf9, 0x04, 0x00, ...u16(delay), 0x00, 0x00);
    push(0x2c, ...u16(0), ...u16(0), ...u16(width), ...u16(height), 0x00);
    const packed = packBlocks(8, lzwEncode(indices, 8));
    for (const b of packed) push(b);
  }
  push(0x3b);
  return Uint8Array.from(out);
}
