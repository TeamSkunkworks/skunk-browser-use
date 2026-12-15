import { redactFrameLabel } from '../snapshot/dom-snapshot.js';
import { clampInt, sliceTable } from '../page-tools.js';

export function formatConsoleRow(row) {
  const level = String(row?.level || 'log').replace(/[\r\n]+/g, ' ');
  const text = String(row?.text || '').replace(/[\r\n]+/g, ' ');
  return `${level}: ${text}`;
}

export function formatNetworkRow(row) {
  const parts = [row.method, row.status, row.url];
  if (row.redirectTo) parts.push(`→ ${row.redirectTo}`);
  if (row.error) parts.push(row.error);
  if (row.closed) parts.push('(closed)');
  return parts.filter((part) => part !== '' && part != null).join(' ');
}

export function tableCursor(cursor) {
  if (!cursor) return { start: 0, digest: '' };
  const parsed = /^(\d+)\.([0-9a-f]{8})$/.exec(String(cursor).trim());
  if (!parsed) return { invalid: true };
  return { start: Number(parsed[1]), digest: parsed[2] };
}

export function normalizeExtractTableFormat(format) {
  const kind = typeof format === 'string' ? format.trim().toLowerCase() : (format || 'tsv');
  if (!kind) return 'tsv';
  if (kind === 'csv' || kind === 'md') return 'tsv';
  if (kind === 'tsv' || kind === 'json') return kind;
  return null;
}

export function formatExtractedTable(raw, { format = 'tsv', maxRows, maxLength, cursor } = {}) {
  const kind = normalizeExtractTableFormat(format);
  if (!kind) return { ok: false, reason: 'bad_format' };
  const parsed = tableCursor(cursor);
  if (parsed.invalid) return { ok: false, reason: 'invalid_cursor' };
  if (!raw?.ok) return { ok: false, reason: raw?.reason || 'not_found' };
  const pageRows = clampInt(maxRows, 1, 1000, 1000);
  const pageLength = clampInt(maxLength, 200, 20000, 8000);
  const paging = raw.paging;
  if (!paging || parsed.start > paging.total || (parsed.digest && parsed.digest !== paging.digest)) {
    return { ok: true, detail: 'stale: the table changed since the previous page. Call extract_table again with no cursor.' };
  }
  const sliced = sliceTable(raw.table, { maxRows: pageRows, maxLength: pageLength, format: kind });
  if (sliced.tooWide) {
    const again = parsed.start ? ' and the same cursor' : '';
    const hint = sliced.minLength <= 20000 ? `Call extract_table again with maxLength ${sliced.minLength} or more${again}.` : 'The headers and first row exceed the 20000-character page limit, so this table cannot be paged.';
    return { ok: true, detail: `too_wide: the headers and first row need at least ${sliced.minLength} characters but maxLength is ${sliced.budget}. ${hint}` };
  }
  const offset = parsed.start + sliced.offset;
  const end = offset + sliced.count;
  const truncated = sliced.count > 0 && end < paging.total;
  const range = sliced.count
    ? `rows=${offset + 1}-${end} of ${paging.total}`
    : `rows=0 of ${paging.total}`;
  const coverage = raw.table?.coverage;
  const declared = coverage?.declaredRows ?? null;
  const unknownTotal = coverage?.unknownTotal === true;
  const renderedOnly = Boolean(coverage?.renderedOnly) || unknownTotal;
  const pageIndices = coverage ? coverage.rowIndices.slice(sliced.offset, sliced.offset + sliced.count).filter((index) => index != null) : [];
  const rowindex = pageIndices.length
    ? ` rowindex=${pageIndices.reduce((min, index) => Math.min(min, index), Infinity)}-${pageIndices.reduce((max, index) => Math.max(max, index), 0)}`
    : '';
  const declaredText = declared != null ? ` declared_rows=${declared}` : '';
  const declaredColumnsText = coverage?.declaredColumns != null ? ` declared_columns=${coverage.declaredColumns}` : '';
  const warning = coverage?.missingColumns
    ? (coverage.missingRows ? 'rendered_rows_and_columns_only' : 'rendered_columns_only')
    : 'rendered_rows_only';
  const coverageText = renderedOnly ? ` coverage=rendered_only warning=${warning}` : '';
  const unknownText = unknownTotal ? ' total=unconfirmed' : '';
  const nextCursor = truncated ? `${end}.${paging.digest}` : '';
  const tail = nextCursor ? `cursor=${nextCursor}` : (renderedOnly ? 'rendered_only' : 'end');
  const cellClip = sliced.clipped || raw.table?.bounded ? ' clipped=cells' : '';
  const columnClip = raw.table?.columnsBounded ? ' clipped=columns' : '';
  const hasHeaders = Array.isArray(raw.table?.headers);
  const headersToken = hasHeaders ? '' : ' headers=none';
  const clipped = Boolean(sliced.clipped || raw.table?.bounded || raw.table?.columnsBounded);
  const frameUrl = raw.frame ? redactFrameLabel(raw.frame.url) : '';
  const source = raw.frame ? (frameUrl ? `frame ${frameUrl}` : 'frame') : raw.source;
  return {
    ok: true,
    detail: `source=${source} format=${kind} ${range}${declaredText}${rowindex}${declaredColumnsText}${coverageText}${unknownText}${cellClip}${columnClip}${headersToken} ${tail}\n${sliced.content}`,
    download: {
      format: kind,
      exact: !renderedOnly && !clipped,
      hasHeaders,
      rowCount: sliced.count,
      body: sliced.content,
      nextCursor,
    },
  };
}
