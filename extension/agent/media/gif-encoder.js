const MIN_CODE_SIZE = 8;
const CLEAR_CODE = 1 << MIN_CODE_SIZE;
const EOI_CODE = CLEAR_CODE + 1;
const FIRST_CODE = EOI_CODE + 1;
const MAX_CODES = 4096;
const MAX_CODE_SIZE = 12;
const TABLE_BITS = 13;
const TABLE_SIZE = 1 << TABLE_BITS;
const TABLE_MASK = TABLE_SIZE - 1;
const TABLE_SHIFT = 32 - TABLE_BITS;
const EMPTY = -1;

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
    pal[i * 3] = Math.round(ri * 255 / 7);
    pal[i * 3 + 1] = Math.round(gi * 255 / 7);
    pal[i * 3 + 2] = bi * 85;
  }
  return pal;
}

const PALETTE = palette256();

class ByteSink {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
    this.length = 0;
  }

  reserve(extra) {
    const need = this.length + extra;
    if (need <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < need) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  byte(value) {
    this.reserve(1);
    this.buf[this.length++] = value;
  }

  bytes(source) {
    this.reserve(source.length);
    this.buf.set(source, this.length);
    this.length += source.length;
  }

  finish() {
    return this.buf.slice(0, this.length);
  }
}

function lzwEncode(indices) {
  const sink = new ByteSink(indices.length >> 1);
  const keys = new Int32Array(TABLE_SIZE).fill(EMPTY);
  const codes = new Int32Array(TABLE_SIZE);
  let codeSize = MIN_CODE_SIZE + 1;
  let nextCode = FIRST_CODE;
  let acc = 0;
  let nbits = 0;

  const write = (code) => {
    acc |= code << nbits;
    nbits += codeSize;
    while (nbits >= 8) {
      sink.byte(acc & 255);
      acc >>>= 8;
      nbits -= 8;
    }
  };

  const reset = () => {
    keys.fill(EMPTY);
    codeSize = MIN_CODE_SIZE + 1;
    nextCode = FIRST_CODE;
  };

  const slotFor = (key) => {
    let slot = Math.imul(key, 0x9e3779b1) >>> TABLE_SHIFT;
    while (keys[slot] !== EMPTY && keys[slot] !== key) slot = (slot + 1) & TABLE_MASK;
    return slot;
  };

  write(CLEAR_CODE);
  if (indices.length) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const b = indices[i];
      const key = (prefix << 8) | b;
      const slot = slotFor(key);
      if (keys[slot] === key) {
        prefix = codes[slot];
        continue;
      }
      write(prefix);
      if (nextCode < MAX_CODES) {
        keys[slot] = key;
        codes[slot] = nextCode;
        nextCode += 1;
        if (nextCode === (1 << codeSize) + 1 && codeSize < MAX_CODE_SIZE) codeSize += 1;
      } else {
        write(CLEAR_CODE);
        reset();
      }
      prefix = b;
    }
    write(prefix);
    if (nextCode === (1 << codeSize) && codeSize < MAX_CODE_SIZE) codeSize += 1;
  }
  write(EOI_CODE);
  if (nbits) sink.byte(acc & 255);
  return sink.finish();
}

function quantizeFrame(rgba, pixelCount) {
  const indices = new Uint8Array(pixelCount);
  for (let p = 0, q = 0; p < pixelCount; p++, q += 4) {
    indices[p] = quantize(rgba[q] || 0, rgba[q + 1] || 0, rgba[q + 2] || 0);
  }
  return indices;
}

export function encodeGif(frames, { delayCs = 20 } = {}) {
  if (!frames?.length) throw new Error('no frames');
  const width = frames[0].width | 0;
  const height = frames[0].height | 0;
  if (width < 1 || height < 1) throw new Error('bad frame size');
  const pixelCount = width * height;
  const sink = new ByteSink(pixelCount);

  sink.bytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
  sink.bytes([...u16(width), ...u16(height), 0xf7, 0x00, 0x00]);
  sink.bytes(PALETTE);
  sink.bytes([0x21, 0xff, 0x0b, ...[...'NETSCAPE2.0'].map((ch) => ch.charCodeAt(0)), 0x03, 0x01, 0x00, 0x00, 0x00]);

  for (const frame of frames) {
    if ((frame.width | 0) !== width || (frame.height | 0) !== height) {
      throw new Error('frame size mismatch');
    }
    const lzw = lzwEncode(quantizeFrame(frame.rgba, pixelCount));
    sink.bytes([0x21, 0xf9, 0x04, 0x00, ...u16(frame.delayCs ?? delayCs), 0x00, 0x00]);
    sink.bytes([0x2c, ...u16(0), ...u16(0), ...u16(width), ...u16(height), 0x00]);
    sink.byte(MIN_CODE_SIZE);
    for (let i = 0; i < lzw.length; i += 255) {
      const n = Math.min(255, lzw.length - i);
      sink.byte(n);
      sink.bytes(lzw.subarray(i, i + n));
    }
    sink.byte(0);
  }
  sink.byte(0x3b);
  return sink.finish();
}
