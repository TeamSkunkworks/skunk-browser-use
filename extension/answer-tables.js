export function serializeAnswerTables(root, delimiter) {
  if (!root) return '';
  const escapeCell = (cell) => {
    const value = cell.innerText;
    const text = (/^(?:\s*[=+\-@]|[\t\r\n])/.test(value) ? "'" : '') + value.replace(/\r\n?/g, '\n');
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
