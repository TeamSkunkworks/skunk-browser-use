async function tokenFileHandle(mode, action) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('agy-bridge', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('connection');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('connection', mode);
      const request = action(transaction.objectStore('connection'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error ?? request.error);
    });
  } finally {
    db.close();
  }
}

async function readToken(handle) {
  const file = await handle.getFile();
  if (file.size > 4096) return null;
  const token = (await file.text()).trim();
  return /^agy-[0-9a-f]{48}$/.test(token) ? token : null;
}

export async function chooseBridgeTokenFile() {
  const [handle] = await globalThis.showOpenFilePicker();
  if (!await readToken(handle)) throw new Error('Invalid bridge token file');
  await tokenFileHandle('readwrite', (store) => store.put(handle, 'tokenFile'));
}

export async function readBridgeTokenFile() {
  try {
    const handle = await tokenFileHandle('readonly', (store) => store.get('tokenFile'));
    if (!handle) return null;
    if (await handle.queryPermission({ mode: 'read' }) !== 'granted') return { denied: true };
    return await readToken(handle);
  } catch {
    return null;
  }
}
