import { METRICS_COLUMNS, metricsTableRows } from './agent/run-metrics.js';

function metricsRow(cells, tag, doc) {
  const row = doc.createElement('tr');
  for (const text of cells) {
    const cell = doc.createElement(tag);
    cell.textContent = text;
    row.appendChild(cell);
  }
  return row;
}

export function fillMetricsRows(tbody, tfoot, metrics, doc = document) {
  const rows = metricsTableRows(metrics);
  tbody.replaceChildren(...rows.body.map((cells) => metricsRow(cells, 'td', doc)));
  tfoot.replaceChildren(metricsRow(rows.foot, 'td', doc));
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
