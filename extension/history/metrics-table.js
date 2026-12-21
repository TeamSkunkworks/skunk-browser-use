import { METRICS_COLUMN_KEYS, metricsTableRows } from '../agent/run-metrics.js';
import { t } from '../shared/i18n.js';

function setTokenCell(cell, text, breakdown, doc) {
  const candidate = cell.firstElementChild;
  const details = candidate?.tagName === 'DETAILS' ? candidate : null;
  if (!breakdown) {
    if (details || cell.textContent !== text) cell.textContent = text;
    return;
  }
  const summary = details?.children[0];
  const body = details?.children[1];
  if (summary && body) {
    if (summary.textContent !== text) summary.textContent = text;
    if (summary.title !== breakdown) summary.title = breakdown;
    if (body.textContent !== breakdown) body.textContent = breakdown;
    return;
  }
  const newSummary = doc.createElement('summary');
  newSummary.textContent = text;
  newSummary.title = breakdown;
  const newBody = doc.createElement('span');
  newBody.className = 'token-breakdown';
  newBody.textContent = breakdown;
  const newDetails = doc.createElement('details');
  newDetails.append(newSummary, newBody);
  cell.replaceChildren(newDetails);
}

function writeRow(row, cells, tokenBreakdown, doc) {
  const last = cells.length - 1;
  cells.forEach((text, cellIndex) => {
    const cell = row.children[cellIndex];
    if (cellIndex === last) setTokenCell(cell, text, tokenBreakdown, doc);
    else if (cell.textContent !== text) cell.textContent = text;
  });
}

function createRow(cells, tag, tokenBreakdown, doc) {
  const row = doc.createElement('tr');
  cells.forEach(() => row.appendChild(doc.createElement(tag)));
  writeRow(row, cells, tokenBreakdown, doc);
  return row;
}

export function fillMetricsRows(tbody, tfoot, metrics, doc = document) {
  const rows = metricsTableRows(metrics);
  while (tbody.children.length > rows.body.length) tbody.lastElementChild.remove();
  rows.body.forEach((cells, index) => {
    const row = tbody.children[index];
    if (row) writeRow(row, cells, rows.tokenBreakdowns[index], doc);
    else tbody.appendChild(createRow(cells, 'td', rows.tokenBreakdowns[index], doc));
  });
  const foot = tfoot.children[0];
  if (foot) writeRow(foot, rows.foot, rows.totalTokenBreakdown, doc);
  else tfoot.appendChild(createRow(rows.foot, 'td', rows.totalTokenBreakdown, doc));
}

export function buildMetricsHeader(doc = document) {
  const thead = doc.createElement('thead');
  const row = doc.createElement('tr');
  for (const key of METRICS_COLUMN_KEYS) {
    const cell = doc.createElement('th');
    cell.setAttribute('data-i18n', key);
    cell.textContent = t(key);
    row.appendChild(cell);
  }
  thead.appendChild(row);
  return thead;
}

export function buildMetricsTable(metrics, doc = document) {
  const table = doc.createElement('table');
  table.className = 'step-metrics';
  const thead = buildMetricsHeader(doc);
  const tbody = doc.createElement('tbody');
  const tfoot = doc.createElement('tfoot');
  table.append(thead, tbody, tfoot);
  fillMetricsRows(tbody, tfoot, metrics, doc);
  return table;
}
