export function serializeAnswerTables(root, delimiter) {
  if (!root) return '';
  const escapeCell = (cell) => {
    const text = cell.innerText.replace(/\r\n?/g, '\n');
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
