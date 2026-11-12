const NUMERIC_CELL = /^\s*[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)%?\s*$/;
const needsFormulaGuard = (value) => /^(?:\s*[=@]|[\t\r\n])/.test(value) || (/^\s*[+-]/.test(value) && !NUMERIC_CELL.test(value));

export function serializeAnswerTables(root, delimiter) {
  if (!root) return '';
  const escapeCell = (cell) => {
    const value = cell.innerText;
    const text = (needsFormulaGuard(value) ? "'" : '') + value.replace(/\r\n?/g, '\n');
    return text.includes(delimiter) || /["\n]/.test(text)
      ? `"${text.replace(/"/g, '""')}"`
      : text;
  };
  return [...root.querySelectorAll('table')]
    .filter((table) => !table.parentElement.closest('table'))
    .map((table) => [...table.rows]
      .map((row) => [...row.cells].map(escapeCell).join(delimiter))
      .join('\r\n'))
    .join('\r\n\r\n');
}
