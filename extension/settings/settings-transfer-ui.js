import { isWiderScope } from '../shared/exec-scope.js';
import { clipSnippet } from '../agent/page-tools.js';
import { isExpiredOnceSchedule, isSupportedScheduleType, positiveTokenBudget } from '../schedule/scheduler.js';
import { focusFirstAvailable } from '../ui/drawer-focus.js';
import { numberLocale, t } from '../shared/i18n.js';
import { HISTORY_SETTING_KEYS, normalizeHistorySettings } from '../history/run-history.js';
import { withSlash } from '../schedule/schedule-form-utils.js';
import { describeImportedReplayPath, importedSettingLabel, importedSettingValue } from './settings-transfer-format.js';
import {
  ScheduleImportReviewStaleError,
  SettingsImportReviewStaleError,
  parseSettingsFile,
  saveSettingsImport,
  shouldEnableImportedSchedule,
} from './settings-transfer.js';
import {
  SITE_NOTES_KEY,
  countDroppedSiteNotes,
  countReplacedSiteNotes,
  mergeSiteNotes,
  normalizeSiteNotes,
} from './site-notes.js';

export function renderImportedSettings(container, settings) {
  const rows = document.createDocumentFragment();
  const entries = Object.entries(settings).filter(([key]) => key !== 'siteNotes');
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'section-hint';
    empty.textContent = t('backup.noSettings');
    rows.append(empty);
  } else {
    for (const [key, value] of entries) {
      const row = document.createElement('div');
      const name = document.createElement('bdi');
      const settingValue = document.createElement('bdi');
      row.className = 'import-review-setting';
      name.textContent = importedSettingLabel(key);
      settingValue.textContent = importedSettingValue(key, value);
      row.append(name, settingValue);
      rows.append(row);
    }
  }
  container.replaceChildren(rows);
}

export function appendReviewText(parent, text) {
  const value = String(text ?? '');
  if (value.length > 200) {
    const disclosure = document.createElement('details');
    const summary = document.createElement('summary');
    const full = document.createElement('bdi');
    summary.textContent = clipSnippet(value, 200);
    full.textContent = value;
    disclosure.append(summary, full);
    parent.append(disclosure);
    return;
  }
  const line = document.createElement('bdi');
  line.textContent = value;
  parent.append(line);
}

export function appendReviewDisclosure(parent, label, value) {
  if (!value) return;
  const disclosure = document.createElement('details');
  const summary = document.createElement('summary');
  const content = document.createElement('pre');
  summary.textContent = label;
  content.textContent = value;
  disclosure.append(summary, content);
  parent.append(disclosure);
}

export function renderShortcutReviewDetails(parent, item, index, scheduleStates, describeSchedule) {
  appendReviewText(parent, item.prompt);
  const scheduleDescription = document.createElement('bdi');
  scheduleDescription.textContent = describeSchedule(item.schedule);
  parent.append(scheduleDescription);
  if (item.title) {
    const title = document.createElement('bdi');
    title.textContent = t('backup.shortcutTitle', { title: item.title });
    parent.append(title);
  }
  const metadata = [];
  const budget = positiveTokenBudget(item.maxTokens);
  if (budget) metadata.push(t('sched.meta.tokens', { count: budget.toLocaleString(numberLocale()) }));
  if (item.closeTabsOnSuccess === true) metadata.push(t('sched.meta.closeTabs'));
  if (item.notifyOnChangeOnly === true) metadata.push(t('sched.notifyChanges'));
  if (item.saveOnComplete === true) metadata.push(t('sched.saveFile'));
  if (metadata.length) {
    const line = document.createElement('bdi');
    line.textContent = metadata.join(' · ');
    parent.append(line);
  }
  if (item.schedule) {
    const schedule = { ...item.schedule };
    delete schedule.lastRunKey;
    delete schedule.lastRunTimestamp;
    appendReviewDisclosure(parent, t('backup.scheduleDetails'), JSON.stringify(schedule, null, 2));
    const status = document.createElement('bdi');
    status.className = 'import-review-schedule-state';
    scheduleStates.push({ index, item, element: status });
    parent.append(status);
  }
  const replayPath = describeImportedReplayPath(item.replayPath);
  if (replayPath) appendReviewDisclosure(parent, t('backup.replayDetails'), replayPath);
  if (item.resultSchema) {
    appendReviewDisclosure(parent, t('backup.resultSchemaDetails'), JSON.stringify(item.resultSchema, null, 2));
  }
}

export function renderImportChoices(group, items, idPrefix, labelForItem, renderDetails, selectedIndexes) {
  const rows = document.createDocumentFragment();
  const choices = items.map((item, index) => {
    const row = document.createElement('div');
    const checkbox = document.createElement('input');
    const label = document.createElement('label');
    const details = document.createElement('div');
    checkbox.id = `import-${idPrefix}-${index}`;
    checkbox.type = 'checkbox';
    checkbox.checked = selectedIndexes === undefined || selectedIndexes.includes(index);
    label.htmlFor = checkbox.id;
    label.textContent = labelForItem(item);
    label.className = 'import-review-label';
    details.className = 'import-review-choice-details';
    row.className = 'import-review-choice';
    renderDetails(details, item, index);
    row.append(checkbox, label, details);
    rows.append(row);
    return checkbox;
  });
  group.hidden = choices.length === 0;
  group.querySelector('.import-review-choices').replaceChildren(rows);
  return choices;
}

export function createSettingsTransferUi({
  elements,
  scheduler,
  runHistoryStore,
  getExecScope,
  describeSchedule,
  applyImportedSettings,
  renderShortcutsList,
  showSettingsTransferMessage,
}) {
  const {
    settingsDrawer,
    btnImportSettings,
    settingsImportInput,
    settingsImportReview,
    importShortcutChoices,
    importSiteNoteChoices,
    importSiteNotesSummary,
    importSettingChoices,
    importHistoryImpact,
    importSettingsImpact,
    importScheduleImpact,
    importReviewStatus,
    importSiteNotesTargets,
    importEnableSchedules,
  } = elements;

  async function readStoredSiteNotes() {
    const stored = await chrome.storage.local.get(SITE_NOTES_KEY);
    return normalizeSiteNotes(stored[SITE_NOTES_KEY]);
  }

  async function previewHistoryDeletions(settings) {
    const stored = await chrome.storage.local.get(HISTORY_SETTING_KEYS);
    return runHistoryStore.previewPrune(normalizeHistorySettings({ ...stored, ...settings }));
  }

  async function reviewSettingsImport(settings, shortcuts, siteNotes, options = {}) {
    const existing = siteNotes.length ? await readStoredSiteNotes() : [];
    const historyDeletions = await previewHistoryDeletions(settings);
    const scheduleStates = [];
    renderImportedSettings(importSettingChoices, settings);
    const reviewNotices = [
      options.siteNotesChanged ? t('backup.siteNotesChanged') : '',
      options.historyImpactChanged ? t('backup.historyImpactChanged') : '',
    ].filter(Boolean);
    importReviewStatus.hidden = reviewNotices.length === 0;
    importReviewStatus.textContent = reviewNotices.join('\n');
    importHistoryImpact.textContent = historyDeletions
      ? t('backup.historyDeleteImpact', { count: historyDeletions.toLocaleString(numberLocale()) })
      : t('backup.historyNoDeleteImpact');
    const impacts = [];
    if (settings.historyEnabled === false) impacts.push(t('backup.historyDisabledImpact'));
    if (settings.historyMaskInputs === false) impacts.push(t('backup.historyMaskDisabledImpact'));
    if (settings.execScope && isWiderScope(settings.execScope, getExecScope())) impacts.push(t('backup.scopeWidenedImpact'));
    importSettingsImpact.hidden = impacts.length === 0;
    importSettingsImpact.textContent = impacts.join('\n');
    const shortcutInputs = renderImportChoices(
      importShortcutChoices,
      shortcuts,
      'shortcut',
      (item) => withSlash(item.command),
      (parent, item, index) => renderShortcutReviewDetails(parent, item, index, scheduleStates, describeSchedule),
      options.selectedShortcutIndexes,
    );
    const noteInputs = renderImportChoices(
      importSiteNoteChoices,
      siteNotes,
      'site-note',
      (item) => item.host,
      (parent, item) => appendReviewText(parent, item.note),
      options.selectedSiteNoteIndexes,
    );
    const selectedSiteNotes = () => siteNotes.filter((_, index) => noteInputs[index].checked);
    let scheduleReviewNow;
    const updateSchedules = () => {
      const now = new Date();
      scheduleReviewNow = now;
      const eligible = shortcuts.filter((item, index) =>
        shortcutInputs[index].checked && item.schedule?.enabled === true &&
        !isExpiredOnceSchedule(item.schedule, now)).length;
      importEnableSchedules.disabled = eligible === 0;
      if (importEnableSchedules.disabled) importEnableSchedules.checked = false;
      importEnableSchedules.parentElement.hidden = importEnableSchedules.disabled;
      importScheduleImpact.hidden = eligible === 0;
      importScheduleImpact.textContent = eligible
        ? importEnableSchedules.checked
          ? t('backup.schedulesEnabledImpact', { count: eligible.toLocaleString(numberLocale()) })
          : t('backup.schedulesDisabledImpact', { count: eligible.toLocaleString(numberLocale()) })
        : '';
      for (const { index, item, element } of scheduleStates) {
        element.hidden = !shortcutInputs[index].checked;
        element.textContent = !isSupportedScheduleType(item.schedule.type)
          ? t('backup.scheduleUnsupported')
          : item.schedule.enabled
            ? isExpiredOnceSchedule(item.schedule, now)
              ? t('backup.scheduleExpired')
              : importEnableSchedules.checked && shortcutInputs[index].checked
                ? t('backup.scheduleWillEnable')
                : t('backup.scheduleDefaultOff')
            : t('backup.scheduleFileOff');
      }
    };
    const updateSiteNotesSummary = () => {
      const selected = selectedSiteNotes();
      importSiteNotesSummary.hidden = selected.length === 0;
      importSiteNotesTargets.hidden = selected.length === 0;
      if (!selected.length) {
        importSiteNotesSummary.textContent = '';
        importSiteNotesTargets.textContent = '';
        return;
      }
      const merged = mergeSiteNotes(existing, selected);
      const replaced = countReplacedSiteNotes(existing, selected);
      const dropped = countDroppedSiteNotes(existing, merged);
      const key = dropped > 0 ? 'backup.siteNotesMergeDrop' : 'backup.siteNotesMerge';
      importSiteNotesSummary.textContent = t(key, { count: selected.length, existing: existing.length, replaced, dropped });
      const importedHosts = new Set(selected.map((item) => item.host));
      const mergedHosts = new Set(merged.map((item) => item.host));
      const replacedHosts = existing.filter((item) => importedHosts.has(item.host)).map((item) => item.host);
      const droppedHosts = existing.filter((item) => !mergedHosts.has(item.host)).map((item) => item.host);
      importSiteNotesTargets.textContent = [
        replacedHosts.length ? t('backup.siteNotesReplaceTargets', { hosts: replacedHosts.join(', ') }) : '',
        droppedHosts.length ? t('backup.siteNotesDropTargets', { hosts: droppedHosts.join(', ') }) : '',
      ].filter(Boolean).join('\n');
    };
    importEnableSchedules.checked = options.enableSchedules === true;
    updateSchedules();
    updateSiteNotesSummary();
    importEnableSchedules.onchange = updateSchedules;
    importShortcutChoices.onchange = updateSchedules;
    settingsImportReview.onsubmit = updateSchedules;
    importSiteNoteChoices.onchange = updateSiteNotesSummary;
    settingsImportReview.returnValue = '';
    settingsImportReview.showModal();
    await new Promise((resolve) => settingsImportReview.addEventListener('close', resolve, { once: true }));
    importEnableSchedules.onchange = null;
    importShortcutChoices.onchange = null;
    settingsImportReview.onsubmit = null;
    importSiteNoteChoices.onchange = null;
    if (settingsImportReview.returnValue !== 'import') return null;
    const selectedShortcutIndexes = shortcutInputs.flatMap((input, index) => input.checked ? [index] : []);
    const selectedSiteNoteIndexes = noteInputs.flatMap((input, index) => input.checked ? [index] : []);
    const selectedShortcuts = shortcuts.filter((_, index) => shortcutInputs[index].checked).map((item) => {
      if (!item.schedule) return item;
      return {
        ...item,
        schedule: {
          ...item.schedule,
          enabled: shouldEnableImportedSchedule(item.schedule, importEnableSchedules.checked, scheduleReviewNow),
        },
      };
    });
    return {
      historyDeletions,
      shortcuts: selectedShortcuts,
      siteNotes: selectedSiteNotes(),
      existingSiteNotes: existing,
      selectedShortcutIndexes,
      selectedSiteNoteIndexes,
      enableSchedules: importEnableSchedules.checked,
    };
  }

  async function handleImportSettingsFile() {
    const file = settingsImportInput.files?.[0];
    if (!file) return;
    btnImportSettings.disabled = true;
    try {
      const { settings: parsedSettings, shortcuts: fileShortcuts } = parseSettingsFile(await file.text());
      const baseSettings = { ...parsedSettings };
      const fileSiteNotes = baseSettings.siteNotes ?? [];
      delete baseSettings.siteNotes;
      let reviewOptions;
      let settings;
      let shortcuts;
      let added;
      let pruneError;
      while (true) {
        const reviewed = await reviewSettingsImport(baseSettings, fileShortcuts, fileSiteNotes, reviewOptions);
        if (!reviewed) return;
        settings = { ...baseSettings };
        if (reviewed.siteNotes.length) settings.siteNotes = reviewed.siteNotes;
        if (settings.execScope && isWiderScope(settings.execScope, getExecScope()) && !globalThis.confirm(t(`scope.confirm.${settings.execScope}`))) {
          delete settings.execScope;
        }
        try {
          const result = await runHistoryStore.applyReviewedPrune(
            settings,
            reviewed.historyDeletions,
            () => saveSettingsImport(
              scheduler,
              settings,
              reviewed.shortcuts,
              {
                ...(reviewed.siteNotes.length ? { expectedSiteNotes: reviewed.existingSiteNotes } : {}),
                scheduleReview: {
                  sourceShortcuts: fileShortcuts,
                  selectedIndexes: reviewed.selectedShortcutIndexes,
                  enableSchedules: reviewed.enableSchedules,
                },
              },
            ),
          );
          if (result.reviewRequired) {
            reviewOptions = {
              selectedShortcutIndexes: reviewed.selectedShortcutIndexes,
              selectedSiteNoteIndexes: reviewed.selectedSiteNoteIndexes,
              enableSchedules: reviewed.enableSchedules,
              siteNotesChanged: reviewOptions?.siteNotesChanged === true,
              historyImpactChanged: true,
            };
            continue;
          }
          added = result.result;
          shortcuts = reviewed.shortcuts;
          pruneError = result.pruneError;
          break;
        } catch (err) {
          if (err instanceof ScheduleImportReviewStaleError) {
            reviewOptions = {
              selectedShortcutIndexes: reviewed.selectedShortcutIndexes,
              selectedSiteNoteIndexes: reviewed.selectedSiteNoteIndexes,
              enableSchedules: reviewed.enableSchedules,
              siteNotesChanged: reviewOptions?.siteNotesChanged === true,
              historyImpactChanged: reviewOptions?.historyImpactChanged === true,
            };
            continue;
          }
          if (!(err instanceof SettingsImportReviewStaleError)) throw err;
          reviewOptions = {
            selectedShortcutIndexes: reviewed.selectedShortcutIndexes,
            selectedSiteNoteIndexes: reviewed.selectedSiteNoteIndexes,
            enableSchedules: reviewed.enableSchedules,
            siteNotesChanged: true,
            historyImpactChanged: reviewOptions?.historyImpactChanged === true,
          };
        }
      }
      const renamed = added.filter((item, index) => item.command !== withSlash(shortcuts[index].command)).length;
      const armed = added.filter((item) => item.schedule?.enabled).length;
      const parts = [t('backup.imported', { settings: Object.keys(settings).length, shortcuts: shortcuts.length })];
      if (renamed) parts.push(t('backup.renamed', { count: renamed }));
      if (pruneError) parts.push(t('backup.importPruneFailed', { message: pruneError.message }));
      if (armed) parts.push(t('backup.armed', { count: armed }));
      try {
        await applyImportedSettings(settings);
        await renderShortcutsList();
      } catch (err) {
        parts.push(t('backup.importRefreshFailed', { message: err.message }));
      }
      showSettingsTransferMessage(parts.join(' '));
    } catch (err) {
      showSettingsTransferMessage(t('backup.importFailed', { message: err.message }), true);
    } finally {
      settingsImportInput.value = '';
      btnImportSettings.disabled = false;
      if (!settingsDrawer.classList.contains('hidden')) focusFirstAvailable(btnImportSettings);
    }
  }

  return {
    reviewSettingsImport,
    handleImportSettingsFile,
  };
}
