export function createGifWorker() {
  return new Worker(new URL('./gif-worker.js', import.meta.url), { type: 'module' });
}

export function encodeGifInWorker(frames, options, createWorker = createGifWorker) {
  return new Promise((resolve, reject) => {
    const worker = createWorker();
    const settle = (fn, value) => {
      worker.terminate();
      fn(value);
    };
    worker.onmessage = ({ data }) => {
      if (data.error) settle(reject, new Error(data.error));
      else settle(resolve, data.bytes);
    };
    worker.onerror = (event) => settle(reject, new Error(event.message || 'gif worker failed'));
    worker.onmessageerror = () => settle(reject, new Error('gif worker response could not be decoded'));
    try {
      worker.postMessage({ frames, options }, frames.map((frame) => frame.rgba.buffer));
    } catch (error) {
      settle(reject, error);
    }
  });
}
