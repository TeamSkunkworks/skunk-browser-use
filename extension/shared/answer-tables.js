const NUMERIC_CELL = /^\s*[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)%?\s*$/;
const needsFormulaGuard = (value) => /^(?:\s*[=@]|[\t\r\n])/.test(value) || (/^\s*[+-]/.test(value) && !NUMERIC_CELL.test(value));

export function serializeTableRows(rows, delimiter, { quoteEmptyRows = false } = {}) {
  const escapeCell = (raw) => {
    const value = String(raw ?? '');
    const text = (needsFormulaGuard(value) ? "'" : '') + value.replace(/\r\n?/g, '\n');
    return text.includes(delimiter) || /["\n]/.test(text)
      ? `"${text.replace(/"/g, '""')}"`
      : text;
  };
  return (rows || [])
    .map((row) => (quoteEmptyRows && row.length === 1 && row[0] === '' ? '""' : row.map(escapeCell).join(delimiter)))
    .join('\r\n');
}

export function serializeAnswerTables(root, delimiter) {
  if (!root) return '';
  return [...root.querySelectorAll('table')]
    .filter((table) => !table.parentElement?.closest('table'))
    .map((table) => serializeTableRows(
      [...table.rows].map((row) => [...row.cells].map((cell) => cell.innerText)),
      delimiter,
    ))
    .join('\r\n\r\n');
}
