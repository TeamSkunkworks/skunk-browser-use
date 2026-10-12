import { encodeGif } from './gif-encoder.js';

self.onmessage = ({ data }) => {
  try {
    const bytes = encodeGif(data.frames, data.options);
    self.postMessage({ bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
