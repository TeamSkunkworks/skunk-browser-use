import { RunStoppedError, RunTimeLimitError, urlsEqualIgnoreHash } from './agent-loop-utils.js';
import { ignoreErrorAsync } from '../../shared/ignore-error.js';
import { formatDownloadContent, MAX_DOWNLOAD_BYTES, parseExtractedTableBody, utf8ByteLength } from '../page-tools.js';

const DOWNLOAD_INVALIDATING_ACTIONS = new Set([
  'click',
  'double_click',
  'right_click',
  'click_at',
  'drag',
  'type',
  'form_input',
  'press_key',
  'upload',
  'hover',
  'scroll',
  'javascript',
  'dialog',
  'call_tool',
]);

function isSavableDownload(data) {
  return Boolean(data?.fromStart && data.exact && !data.nextCursor && !data.oversized);
}

function rowsBytes(rows) {
  let bytes = 0;
  for (const row of rows) {
    for (const cell of row) bytes += utf8ByteLength(cell) + 1;
  }
  return bytes;
}

function parseDownloadChunk(source, download) {
  if (!download) return null;
  const nextCursor = String(download.nextCursor || '');
  const exact = Boolean(download.exact);
  if (source === 'read') {
    const text = String(download.text ?? '');
    return { text, size: utf8ByteLength(text), exact, nextCursor };
  }
  const body = parseExtractedTableBody(download.body, {
    format: download.format,
    hasHeaders: download.hasHeaders !== false,
    rowCount: download.rowCount,
  });
  if (!body) return null;
  const size = rowsBytes(body.headers ? [body.headers, ...body.rows] : body.rows);
  return { ...body, size, exact, nextCursor };
}

function downloadCursorOffset(cursor) {
  const value = String(cursor ?? '').trim();
  if (!value) return 0;
  const match = /^(\d+)\.([0-9a-f]{8})$/.exec(value);
  if (!match) return null;
  const offset = Number(match[1]);
  return Number.isSafeInteger(offset) ? offset : null;
}

function dropOversizedContent(source, data) {
  if (!data.oversized && data.size <= MAX_DOWNLOAD_BYTES) return data;
  const emptied = source === 'read' ? { text: '' } : { headers: null, rows: [] };
  return { ...data, ...emptied, oversized: true };
}

function appendDownloadChunk(source, prev, chunk) {
  const merged = { ...prev, exact: prev.exact && chunk.exact, nextCursor: chunk.nextCursor };
  if (prev.oversized) return merged;
  if (source === 'read') {
    return dropOversizedContent(source, { ...merged, text: prev.text + chunk.text, size: prev.size + chunk.size });
  }
  for (const row of chunk.rows) prev.rows.push(row);
  return dropOversizedContent(source, { ...merged, size: prev.size + rowsBytes(chunk.rows) });
}

function incompleteSourceDetail(source, data) {
  if (!data.exact) {
    if (source === 'read') {
      return 'incomplete source: read could not cover all frames. Retry read from the start or use ref to read a specific element, then save.';
    }
    return 'incomplete source: extract_table was clipped or rendered_only, so it cannot be saved exactly. Narrow the target with ref (and/or raise maxRows up to 1000 / maxLength up to 20000) and extract again from the start, then save.';
  }
  if (!data.fromStart) {
    return `incomplete source: the stored ${source} pages do not start from the beginning. Run ${source} again without cursor, continue with cursor until the result ends, then save.`;
  }
  return `incomplete source: ${source} has more pages. Continue ${source} with its last cursor until the result ends (no cursor), then save.`;
}

export class AgentDownload {
  constructor({ tabs, getCdpController, getSignal, assertRunTimeRemaining, getSecretVault, refreshSecretVault }) {
    this.tabs = tabs;
    this.getCdpController = getCdpController;
    this.getSignal = getSignal;
    this.assertRunTimeRemaining = assertRunTimeRemaining;
    this.getSecretVault = getSecretVault;
    this.refreshSecretVault = refreshSecretVault;
    this.clearDownloadSources();
  }

  get cdpController() {
    return this.getCdpController();
  }

  invalidateAfterAction(actionType) {
    if (DOWNLOAD_INVALIDATING_ACTIONS.has(actionType)) this.clearDownloadSources({ pageMayHaveChanged: true });
  }

  clearDownloadSources({ pageMayHaveChanged = false } = {}) {
    const prev = this.lastDownloadSources || {};
    const prevInvalidated = this.downloadSourceInvalidated || {};
    this.downloadSourceInvalidated = {
      extract_table: pageMayHaveChanged ? Boolean(prev.extract_table || prevInvalidated.extract_table) : false,
      read: pageMayHaveChanged ? Boolean(prev.read || prevInvalidated.read) : false,
    };
    this.lastDownloadSources = { extract_table: null, read: null };
    this.lastDownloadSourceKind = '';
  }

  async downloadSourcePageMatches(tabId, url, document) {
    if (this.tabs.targetTabId !== tabId) return false;
    if (typeof this.cdpController.readMainDocument === 'function') {
      if (!document?.id) return false;
      try {
        const current = await this.cdpController.readMainDocument(tabId);
        return Boolean(current?.id === document.id && urlsEqualIgnoreHash(url, current.url));
      } catch {
        return false;
      }
    }
    const currentUrl = await this.tabs.currentTabUrl(tabId);
    return Boolean(currentUrl && urlsEqualIgnoreHash(url, currentUrl));
  }

  storeDownloadSource(source, action, tabId, result, url = null, document = null) {
    const documentId = document?.id ?? null;
    const chunk = result?.ok && !(this.getSecretVault()?.entries?.length > 0)
      ? parseDownloadChunk(source, result.download)
      : null;
    if (!chunk) {
      this.lastDownloadSources[source] = null;
      this.downloadSourceInvalidated[source] = false;
      return;
    }
    const ref = String(action?.ref || '');
    const cursor = String(action?.cursor || '').trim();
    const prev = this.lastDownloadSources[source];
    const continues = Boolean(cursor)
      && prev?.nextCursor === cursor
      && prev.tabId === (tabId ?? null)
      && prev.ref === ref
      && prev.documentId === documentId
      && urlsEqualIgnoreHash(prev.url, url);
    const data = continues
      ? appendDownloadChunk(source, prev, chunk)
      : dropOversizedContent(source, { ...chunk, fromStart: !cursor });
    this.lastDownloadSources[source] = {
      ...data,
      ref,
      tabId: tabId ?? null,
      url: url ?? null,
      documentId,
      loaderId: document?.loaderId,
      storedAt: continues ? prev.storedAt : Date.now(),
    };
    this.downloadSourceInvalidated[source] = false;
    if (isSavableDownload(data)) this.lastDownloadSourceKind = source;
  }

  availableDownloadSource() {
    const last = this.lastDownloadSourceKind;
    if (last && isSavableDownload(this.lastDownloadSources?.[last])) return last;
    return ['extract_table', 'read'].find((source) => isSavableDownload(this.lastDownloadSources?.[source])) ?? '';
  }

  completedDownload(refreshSecretVault) {
    const source = this.availableDownloadSource();
    if (!source) return null;
    const data = this.lastDownloadSources[source];
    const controller = this.cdpController;
    const format = source === 'extract_table' ? 'csv' : 'md';
    return {
      storedAt: data.storedAt,
      save: () => saveSourceContent(controller, source, data, {
        format,
        async validateTab(tab) {
          if (!tab) return { ok: false, reason: 'tab_closed' };
          if ((await refreshSecretVault()).entries.length) return { ok: false, reason: 'secret_values_registered' };
          const current = await ignoreErrorAsync(() => controller.readMainDocument(data.tabId), null);
          if (!current || !data.loaderId || current.loaderId !== data.loaderId || !urlsEqualIgnoreHash(data.url, current.url)) {
            if (!await ignoreErrorAsync(() => chrome.tabs.get(data.tabId), null)) return { ok: false, reason: 'tab_closed' };
            return { ok: false, reason: 'no_source_result', detail: 'page changed since extraction, extract again' };
          }
          return null;
        },
      }),
    };
  }

  async extractAndSaveDownload(tabId, { source, format, filename, ref, maxRows, maxLength, frameId, sessionId, document } = {}) {
    const signal = this.getSignal();
    let pageCount = 0;
    let rowCount = 0;
    let characterCount = 0;
    let extractionComplete = false;
    const clearSource = () => {
      this.lastDownloadSources[source] = null;
      if (this.lastDownloadSourceKind === source) this.lastDownloadSourceKind = '';
      this.downloadSourceInvalidated[source] = false;
    };
    const countLabel = () => source === 'extract_table' ? `rows=${rowCount}` : `characters=${characterCount}`;
    const countFields = () => source === 'extract_table' ? { rowCount } : { characterCount };
    const failure = (reason, partial = pageCount > 0) => {
      const code = typeof reason === 'string' && /^[a-z][a-z0-9_]*$/i.test(reason) ? reason : 'extraction_failed';
      return {
        ok: false,
        reason: code,
        ...countFields(),
        pageCount,
        complete: false,
        partial,
        detail: `${countLabel()} pages=${pageCount} complete=false partial=${partial} error=${code}`,
      };
    };

    clearSource();
    try {
      this.assertRunTimeRemaining(signal);
      const sourceUrl = await this.tabs.currentTabUrl(tabId);
      this.assertRunTimeRemaining(signal);
      if (!sourceUrl) return failure('tab_closed', false);

      let sourceDocument = document || null;
      if (typeof this.cdpController.readMainDocument === 'function') {
        let currentDocument;
        try {
          currentDocument = await this.cdpController.readMainDocument(tabId);
        } catch {
          currentDocument = null;
        }
        if (!currentDocument?.id
          || (sourceDocument && sourceDocument.id !== currentDocument.id)
          || !urlsEqualIgnoreHash(sourceUrl, currentDocument.url)
          || (sourceDocument && !urlsEqualIgnoreHash(sourceDocument.url, currentDocument.url))) {
          return failure('no_source_result', false);
        }
        sourceDocument = currentDocument;
      } else if (sourceDocument && !urlsEqualIgnoreHash(sourceUrl, sourceDocument.url)) {
        return failure('no_source_result', false);
      }

      let cursor = '';
      while (true) {
        this.assertRunTimeRemaining(signal);
        await this.refreshSecretVault();
        if (this.getSecretVault().entries.length) return failure('secret_values_registered');
        if (!await this.downloadSourcePageMatches(tabId, sourceUrl, sourceDocument)) return failure('no_source_result');

        let result;
        try {
          result = source === 'read'
            ? await this.cdpController.readText(tabId, {
              ref,
              cursor,
              maxLength: maxLength === undefined || maxLength === null ? 20000 : maxLength,
              frameId,
              sessionId,
            })
            : await this.cdpController.extractTable(tabId, {
              ref,
              cursor,
              maxRows: maxRows === undefined || maxRows === null ? 1000 : maxRows,
              maxLength: maxLength === undefined || maxLength === null ? 20000 : maxLength,
              format: 'tsv',
              frameId,
              sessionId,
            });
        } catch (error) {
          if (error instanceof RunTimeLimitError || error instanceof RunStoppedError) throw error;
          return failure('extraction_failed');
        }

        this.assertRunTimeRemaining(signal);
        await this.refreshSecretVault();
        if (this.getSecretVault().entries.length) return failure('secret_values_registered');
        if (!await this.downloadSourcePageMatches(tabId, sourceUrl, sourceDocument)) return failure('no_source_result');
        if (!result?.ok) return failure(result?.reason || 'extraction_failed');

        const chunk = parseDownloadChunk(source, result.download);
        if (!chunk) return failure('incomplete_source');
        pageCount += 1;
        if (source === 'extract_table') {
          const reportedRows = result.download?.rowCount;
          if (!Number.isSafeInteger(reportedRows) || reportedRows !== chunk.rows.length) return failure('incomplete_source', true);
          rowCount += chunk.rows.length;
        } else {
          characterCount += chunk.text.length;
        }

        const currentOffset = downloadCursorOffset(cursor);
        const nextOffset = downloadCursorOffset(chunk.nextCursor);
        const advance = source === 'extract_table' ? chunk.rows.length : chunk.text.length;
        if (currentOffset === null || (chunk.nextCursor && (nextOffset === null || nextOffset <= currentOffset || nextOffset !== currentOffset + advance))) {
          return failure('invalid_cursor', true);
        }
        if (!chunk.exact) return failure('incomplete_source', true);

        this.storeDownloadSource(source, { ref, cursor }, tabId, result, sourceUrl, sourceDocument);
        const data = this.lastDownloadSources[source];
        if (!data) return failure('incomplete_source', true);
        if (data.oversized) return failure('size_limit_exceeded', true);
        if (!data.exact || !data.fromStart) return failure('incomplete_source', true);

        if (chunk.nextCursor) {
          if (data.nextCursor !== chunk.nextCursor) return failure('invalid_cursor', true);
          cursor = chunk.nextCursor;
          continue;
        }
        if (data.nextCursor || !isSavableDownload(data)) return failure('incomplete_source', true);
        break;
      }

      await this.refreshSecretVault();
      if (this.getSecretVault().entries.length) return failure('secret_values_registered');
      if (!await this.downloadSourcePageMatches(tabId, sourceUrl, sourceDocument)) return failure('no_source_result');
      if (!isSavableDownload(this.lastDownloadSources[source])) return failure('incomplete_source', true);

      extractionComplete = true;
      const saved = await this.saveDownloadFromSource(tabId, {
        source,
        format,
        filename,
        document: sourceDocument,
      });
      const metadata = `${countLabel()} pages=${pageCount} complete=true partial=false`;
      if (!saved?.ok) {
        const code = typeof saved?.reason === 'string' && /^[a-z][a-z0-9_]*$/i.test(saved.reason) ? saved.reason : 'download_failed';
        return {
          ...saved,
          ok: false,
          reason: code,
          ...countFields(),
          pageCount,
          complete: true,
          partial: false,
          downloadState: 'failed',
          detail: `${metadata} download=failed error=${code}`,
        };
      }
      const downloadState = saved.downloadState === 'completed' ? 'completed' : 'unconfirmed';
      return {
        ...saved,
        ...countFields(),
        pageCount,
        complete: true,
        partial: false,
        downloadState,
        detail: `${metadata} download=${downloadState}`,
      };
    } finally {
      if (!extractionComplete) clearSource();
    }
  }

  async saveDownloadFromSource(tabId, {
    source: rawSource,
    format: rawFormat,
    filename,
    all = false,
    ref,
    cursor,
    maxRows,
    maxLength,
    frameId,
    sessionId,
    document,
  } = {}) {
    const signal = this.getSignal();
    if (this.getSecretVault().entries.length) return { ok: false, reason: 'secret_values_registered' };
    const source = String(rawSource || '').trim().toLowerCase();
    if (source !== 'extract_table' && source !== 'read') return { ok: false, reason: 'bad_args' };
    const format = String(rawFormat || '').trim().toLowerCase();
    if (!['csv', 'tsv', 'json', 'md'].includes(format)) return { ok: false, reason: 'bad_format' };
    if (all) {
      if (String(cursor || '').trim()) return { ok: false, reason: 'bad_args' };
      return this.extractAndSaveDownload(tabId, {
        source,
        format,
        filename,
        ref,
        maxRows,
        maxLength,
        frameId,
        sessionId,
        document,
      });
    }
    const data = this.lastDownloadSources?.[source];
    if (!data) {
      if (this.downloadSourceInvalidated?.[source]) {
        return { ok: false, reason: 'no_source_result', detail: 'page may have changed since extraction, extract again' };
      }
      return { ok: false, reason: 'no_source_result' };
    }
    const currentUrl = await this.tabs.currentTabUrl(tabId);
    this.assertRunTimeRemaining(signal);
    if (!currentUrl) return { ok: false, reason: 'tab_closed' };
    if (data.tabId !== (tabId ?? null) || !urlsEqualIgnoreHash(data.url, currentUrl)) {
      this.lastDownloadSources[source] = null;
      return { ok: false, reason: 'no_source_result', detail: 'page changed since extraction, extract again' };
    }
    const verifyDocument = typeof this.cdpController.readMainDocument === 'function';
    if ((verifyDocument || document) && (!document?.id || !data.documentId
      || data.documentId !== document.id || !await this.downloadSourcePageMatches(tabId, data.url, document))) {
      this.lastDownloadSources[source] = null;
      return { ok: false, reason: 'no_source_result', detail: 'page changed since extraction, extract again' };
    }
    if (data.oversized) return { ok: false, reason: 'size_limit_exceeded' };
    if (!isSavableDownload(data)) {
      return { ok: false, reason: 'incomplete_source', detail: incompleteSourceDetail(source, data) };
    }
    return saveSourceContent(this.cdpController, source, data, { format, filename, signal });
  }
}

function saveSourceContent(controller, source, data, options) {
  const content = formatDownloadContent(source, data, options.format);
  if (content == null) return { ok: false, reason: 'bad_format' };
  if (utf8ByteLength(content) > MAX_DOWNLOAD_BYTES) return { ok: false, reason: 'size_limit_exceeded' };
  return controller.saveDownload(data.tabId, { ...options, content });
}
