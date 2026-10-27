import { METRICS_COLUMNS, metricsTableRows } from './agent/run-metrics.js';

function metricsRow(cells, tag, doc, tokenTitle = '') {
  const row = doc.createElement('tr');
  for (const text of cells) {
    const cell = doc.createElement(tag);
    cell.textContent = text;
    row.appendChild(cell);
  }
  if (tokenTitle) row.children[cells.length - 1].title = tokenTitle;
  return row;
}

export function fillMetricsRows(tbody, tfoot, metrics, doc = document) {
  const rows = metricsTableRows(metrics);
  while (tbody.children.length > rows.body.length) tbody.lastElementChild.remove();
  rows.body.forEach((cells, index) => {
    const row = tbody.children[index];
    if (!row) {
      tbody.appendChild(metricsRow(cells, 'td', doc, rows.tokenTitles[index]));
      return;
    }
    cells.forEach((text, cellIndex) => {
      if (row.children[cellIndex].textContent !== text) row.children[cellIndex].textContent = text;
    });
    const tokenCell = row.children[cells.length - 1];
    if (tokenCell.title !== rows.tokenTitles[index]) tokenCell.title = rows.tokenTitles[index];
  });
  tfoot.replaceChildren(metricsRow(rows.foot, 'td', doc, rows.totalTokenTitle));
}

export function buildMetricsTable(metrics, doc = document) {
  const table = doc.createElement('table');
  table.className = 'step-metrics';
  const thead = doc.createElement('thead');
  thead.appendChild(metricsRow(METRICS_COLUMNS, 'th', doc));
  const tbody = doc.createElement('tbody');
  const tfoot = doc.createElement('tfoot');
  table.append(thead, tbody, tfoot);
  fillMetricsRows(tbody, tfoot, metrics, doc);
  return table;
}
