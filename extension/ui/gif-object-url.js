export function revokeGifObjectUrl(img, urlApi = URL) {
  const url = img?.dataset?.gifObjectUrl || '';
  if (!url.startsWith('blob:')) return false;
  delete img.dataset.gifObjectUrl;
  urlApi.revokeObjectURL(url);
  return true;
}

export function assignGifObjectUrl(img, blob, urlApi = URL) {
  if (!img) return '';
  revokeGifObjectUrl(img, urlApi);
  const url = urlApi.createObjectURL(blob);
  if (!img.dataset) img.dataset = {};
  img.dataset.gifObjectUrl = url;
  const release = () => {
    if (img.dataset.gifObjectUrl === url) revokeGifObjectUrl(img, urlApi);
  };
  if (typeof img.addEventListener === 'function') {
    img.addEventListener('load', release, { once: true });
    img.addEventListener('error', release, { once: true });
  }
  img.src = url;
  img.hidden = false;
  return url;
}

export function revokeGifUrlsUnder(node, urlApi = URL) {
  if (!node || typeof node !== 'object') return 0;
  const imgs = [];
  if (node.classList?.contains('run-gif') || node.matches?.('.run-gif')) imgs.push(node);
  if (typeof node.querySelectorAll === 'function') {
    for (const img of node.querySelectorAll('.run-gif')) imgs.push(img);
  }
  let revoked = 0;
  for (const img of imgs) {
    if (revokeGifObjectUrl(img, urlApi)) revoked += 1;
  }
  return revoked;
}
