import { isRunTermination } from '../loop/agent-loop-utils.js';
import { ignoreErrorAsync } from '../../shared/ignore-error.js';
import { clampInt, countPdfPages, DOWNLOAD_MIME_TYPES, MAX_DOWNLOAD_BYTES, MAX_PDF_BYTES, redactNetUrl, sanitizeDownloadFilename, sanitizePdfFilename, saveBlobToFile, utf8ByteLength } from '../page-tools.js';

function addDownload(downloads, entry) {
  downloads.push(entry);
  if (downloads.length > 20) downloads.shift();
}

function formatDownloadRow(row) {
  return [row.state, row.filename, row.url].filter(Boolean).join(' ');
}

function recordUnconfirmedDownload(controller, { guidPrefix, filename, url, byteLength }) {
  const downloadEntry = {
    guid: `${guidPrefix}-${Date.now()}`,
    filename,
    url: url ? redactNetUrl(url, (text) => controller.secretVault.redact(text)) : '',
    state: 'unconfirmed',
    received: 0,
    total: byteLength,
  };
  addDownload(controller.downloads, downloadEntry);
  return { ok: true, downloadState: downloadEntry.state, detail: formatDownloadRow(downloadEntry) };
}

export function formatDownloadDetail(downloads) {
  if (!downloads?.length) return '';
  return downloads.slice(-10).map(formatDownloadRow).join('\n');
}

export function recordDownloadEvent(downloads, method, params, redact) {
  if (method === 'Page.downloadWillBegin') {
    addDownload(downloads, {
      guid: params?.guid || '',
      filename: params?.suggestedFilename || 'download',
      url: redactNetUrl(params?.url || '', redact),
      state: 'inProgress',
    });
    return;
  }
  const row = downloads.findLast((item) => item.guid === params?.guid);
  if (row) {
    row.state = params?.state || row.state;
    row.received = params?.receivedBytes;
    row.total = params?.totalBytes;
  }
}

function closePdfStream(controller, target, stream) {
  void ignoreErrorAsync(() => controller.sendCommand(
    target, 'IO.close', { handle: stream }, undefined, { allowDuringDialog: true },
  ));
}

export function closeLatePdfStream(controller, target, method, params, result) {
  if (method === 'Page.printToPDF' && params.transferMode === 'ReturnAsStream'
      && typeof result?.stream === 'string' && result.stream) {
    closePdfStream(controller, target, result.stream);
  }
}

function failedPdf(reason) {
  return { ok: false, reason, downloadState: 'failed' };
}

function shouldRethrowPdfError(err) {
  return isRunTermination(err) || Boolean(err?.isDialogOpened || err?.isAborted || err?.isDeadlineExceeded);
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (shouldRethrowPdfError(signal.reason)) throw signal.reason;
  throw Object.assign(new Error('CDP command aborted'), { isAborted: true });
}

async function readPdfTab(tabId, signal) {
  throwIfAborted(signal);
  if (!signal) return ignoreErrorAsync(() => chrome.tabs.get(tabId), null);
  let onAbort;
  try {
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const tab = await Promise.race([ignoreErrorAsync(() => chrome.tabs.get(tabId), null), aborted]);
    throwIfAborted(signal);
    return tab;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function savePdf(controller, tabId, { landscape, printBackground, filename, maxBytes, signal } = {}) {
  return controller.withSession(tabId, async (target) => {
    try {
      throwIfAborted(signal);
      const printParams = { transferMode: 'ReturnAsStream' };
      if (landscape !== undefined) printParams.landscape = Boolean(landscape);
      if (printBackground !== undefined) printParams.printBackground = Boolean(printBackground);

      const { stream } = await controller.sendCommand(target, 'Page.printToPDF', printParams, undefined, { signal }) ?? {};
      if (typeof stream !== 'string' || !stream) return failedPdf('pdf_failed');

      const byteLimit = clampInt(maxBytes, 1, MAX_PDF_BYTES, MAX_PDF_BYTES);
      const chunks = [];
      let byteLength = 0;
      try {
        while (true) {
          const size = Math.min(64 * 1024, byteLimit - byteLength + 1);
          const { data, base64Encoded, eof } = await controller.sendCommand(
            target, 'IO.read', { handle: stream, size }, undefined, { signal },
          );
          if (typeof data !== 'string' || (!data && !eof)) return failedPdf('pdf_failed');
          const padding = base64Encoded ? (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) : 0;
          const sizeInBytes = base64Encoded ? Math.floor(data.length * 3 / 4) - padding : data.length;
          if (sizeInBytes > byteLimit - byteLength) return failedPdf('size_limit_exceeded');
          if (data) {
            let chunk;
            if (base64Encoded && typeof Uint8Array.fromBase64 === 'function') {
              chunk = Uint8Array.fromBase64(data);
            } else {
              const binary = base64Encoded ? atob(data) : data;
              chunk = new Uint8Array(binary.length);
              for (let i = 0; i < binary.length; i += 1) chunk[i] = binary.charCodeAt(i);
            }
            chunks.push(chunk);
            byteLength += chunk.byteLength;
          }
          if (eof) break;
        }
      } finally {
        closePdfStream(controller, target, stream);
      }
      throwIfAborted(signal);
      controller.assertTargetActive?.(target);
      if (!byteLength) return failedPdf('pdf_failed');

      let targetUrl = '';
      let targetTitle = '';
      if (typeof chrome !== 'undefined' && chrome.tabs?.get && Number.isInteger(tabId)) {
        const tab = await readPdfTab(tabId, signal);
        if (tab) {
          targetUrl = tab.url || '';
          targetTitle = tab.title || '';
        }
      }
      if (!targetUrl) {
        const info = await controller.sendCommand(target, 'Target.getTargetInfo', {}, undefined, { signal }).catch((err) => {
          if (shouldRethrowPdfError(err)) throw err;
          return null;
        });
        targetUrl = info?.targetInfo?.url || '';
        targetTitle = info?.targetInfo?.title || targetTitle;
      }

      throwIfAborted(signal);
      controller.assertTargetActive?.(target);
      const pages = countPdfPages(chunks);
      const safeName = sanitizePdfFilename(filename, targetTitle);
      const blob = new Blob(chunks, { type: 'application/pdf' });
      if (!saveBlobToFile(blob, safeName)) return failedPdf('download_failed');

      const pageText = pages === 1 ? '1 page' : `${pages} pages`;
      return recordUnconfirmedDownload(controller, {
        guidPrefix: 'pdf',
        filename: `${safeName} (${pageText})`,
        url: targetUrl,
        byteLength,
      });
    } catch (err) {
      if (shouldRethrowPdfError(err)) throw err;
      return failedPdf(err?.message || 'pdf_failed');
    }
  });
}

export async function saveDownload(controller, tabId, { content, format, filename, maxBytes, signal, validateTab } = {}) {
  const assertActive = controller.runAssertActive;
  const fmt = String(format || '').trim().toLowerCase();
  const mimeType = DOWNLOAD_MIME_TYPES[fmt];
  if (!mimeType) return { ok: false, reason: 'bad_format' };
  if (typeof content !== 'string') return { ok: false, reason: 'no_source_result' };
  const payload = fmt === 'csv' ? `\uFEFF${content}` : content;
  const byteLength = utf8ByteLength(payload);
  const byteLimit = clampInt(maxBytes, 1, MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_BYTES);
  if (byteLength > byteLimit) {
    return { ok: false, reason: 'size_limit_exceeded' };
  }
  const tab = typeof chrome !== 'undefined' && chrome.tabs?.get && Number.isInteger(tabId)
    ? await ignoreErrorAsync(() => chrome.tabs.get(tabId), null)
    : null;
  if (validateTab) {
    const failure = await validateTab(tab);
    if (failure) return failure;
  }
  signal?.throwIfAborted();
  assertActive?.();
  const safeName = sanitizeDownloadFilename(filename, fmt, tab?.title);
  const blob = new Blob([payload], { type: mimeType });
  if (!saveBlobToFile(blob, safeName)) return { ok: false, reason: 'download_failed' };
  return recordUnconfirmedDownload(controller, {
    guidPrefix: 'download',
    filename: safeName,
    url: tab?.url,
    byteLength,
  });
}
