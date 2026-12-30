import { clearAgyRefs, composePageTextSource, pageModalHelpersSource } from '../snapshot/dom-snapshot.js';
import { domRoots, frameDocument } from '../snapshot/dom-traversal.js';
import { hiddenStyle, insideClosedDetails } from '../snapshot/snapshot-masking.js';
import { ignoreErrorSource } from '../../shared/ignore-error.js';
import { ACTION_RESULT_CAP, clipText, pageTextCapInline, textHelpersSource } from '../page-tools.js';
import { findRefSource, sanitizeRef } from './shared.js';

function waitNodeShown(el, rect = el.getBoundingClientRect?.()) {
  if (!(rect?.width > 0 && rect?.height > 0) || insideClosedDetails(el)) return false;
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }
  const style = (el.ownerDocument?.defaultView ?? window).getComputedStyle(el);
  return !hiddenStyle(style) && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0';
}

export function buildWaitProbeScript({ ref, text, url, state, storedSecretValues = [] } = {}) {
  const cleanRef = ref ? String(sanitizeRef(ref)) : '';
  const payload = JSON.stringify({
    ref: cleanRef,
    text: clipText(String(text || ''), 200),
    url: clipText(String(url || ''), 300),
    state: state === 'hidden' ? 'hidden' : 'visible',
  });
  return `(() => {
    const want = ${payload};
    if (want.url && !String(location.href || '').includes(want.url)) {
      return { matched: false, detail: 'url waiting' };
    }
    ${composePageTextSource({ storedSecretValues })}
    function normalizeText(value) {
      return String(value || '').replace(/\\s+/g, ' ').toLowerCase();
    }
    function safeBodyText(root) {
      if (!root) return '';
      if (!root.childNodes || typeof getComputedStyle !== 'function') return '';
      function walk(node, parentShown = true, inertAncestor = false) {
        if (node.nodeType === 3) return parentShown && !inertAncestor ? (node.textContent || '') : '';
        if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|DATALIST|OPTION)$/i.test(node.tagName || '')) return '';
        const inert = inertNode(node) || (inertAncestor && !nativeModalNode(node));
        const style = getComputedStyle(node);
        if (hiddenStyle(style) || style.opacity === '0' || zeroAreaClip(style)) return '';
        if (isSensitiveValueControl(node)) {
          if (isEditableElement(node)) return '';
          const actionsOf = (parent, ancestorInert) => Array.from(visibleChildNodesOf(parent), (child) => {
            if (child.nodeType !== 1) return '';
            const childStyle = getComputedStyle(child);
            if (hiddenStyle(childStyle) || childStyle.opacity === '0' || zeroAreaClip(childStyle)) return '';
            if (isActionControl(child) && !hasInheritedSensitiveAncestor(child)) return '\\n' + walk(child, style.visibility === 'visible', ancestorInert);
            const childInert = inertNode(child) || (ancestorInert && !nativeModalNode(child));
            return actionsOf(child, childInert);
          }).join('');
          return actionsOf(node, inert);
        }
        if (hasInheritedSensitiveAncestor(node)) return '';
        const shown = !inert && style.visibility === 'visible';
        if (node.tagName === 'BR') return shown ? '\\n' : '';
        const block = shown && !['inline', 'contents', 'inline-block'].includes(style.display);
        const content = node.tagName === 'SELECT'
          ? (shown ? Array.from(node.selectedOptions, (option) => maskSelectOptionLabel(option.label)).join(' ') : '')
          : Array.from(visibleChildNodesOf(node), (child) => walk(child, shown, inert)).join('');
        return (block ? '\\n' : '') + content + (block ? '\\n' : '');
      }
      return walk(root);
    }
    function textOk() {
      if (!want.text) return true;
      const needle = normalizeText(want.text);
      let activeModals = null;
      try { activeModals = activeModalsIn(document); } catch (e) { activeModals = null; }
      if (activeModals && !activeModals.length) {
        let bodyText = '';
        try { bodyText = maskSensitivePlainText(redactSensitiveBodyText(safeBodyText(document.body))); } catch (e) { bodyText = ''; }
        if (normalizeText(bodyText).includes(needle)) return true;
      } else if (activeModals?.length) {
        for (const modal of activeModals) {
          let modalText = '';
          try { modalText = maskSensitivePlainText(redactSensitiveBodyText(safeBodyText(modal))); } catch (e) { modalText = ''; }
          if (normalizeText(modalText).includes(needle)) return true;
        }
      }
      let composed = '';
      try { composed = composePageText(document, activeModals ? { modals: activeModals } : undefined); } catch (e) { composed = ''; }
      return normalizeText(composed).includes(needle);
    }
    ${waitNodeShown.toString()}
    function refOk() {
      ${cleanRef ? `
        ${findRefSource(cleanRef)}
        const el = findRef();
        if (!el) return false;
        if (el.tagName !== 'AREA') return waitNodeShown(el);
        const host = imageMapHostOf(el);
        return Boolean(host && waitNodeShown(host, areaRectOf(el, host)));
      ` : 'return true;'}
    }
    const visible = want.state === 'visible';
    const matched = (!want.text || textOk() === visible) && (!want.ref || refOk() === visible);
    const present = visible ? matched : !matched;
    const detail = matched
      ? (want.url && !want.text && !want.ref ? 'url contains ' + want.url : want.state)
      : 'waiting';
    return { matched, present, urlMatched: true, detail };
  })()`;
}

export function buildFrameHostShownScript() {
  return `function () {
    ${waitNodeShown.toString()}
    ${pageModalHelpersSource()}
    if (!waitNodeShown(this)) return false;
    const doc = this.ownerDocument;
    if (!doc?.defaultView) return true;
    const activeModals = activeModalsIn(doc, styleFor(doc));
    return !activeModals.length || activeModals.some((modal) => insideNode(this, modal));
  }`;
}

export function buildSiteToolScript(mode, name, args) {
  const payload = JSON.stringify({
    mode: mode === 'call' || mode === 'names' ? mode : 'list',
    name: String(name || ''),
    args: args && typeof args === 'object' ? args : {},
  });
  return `(async () => {
    ${ignoreErrorSource()}
    ${textHelpersSource()}
    const request = ${payload};
    function contexts() {
      const found = [];
      ignoreError(() => { if (document.modelContext) found.push({ api: 'document.modelContext', ctx: document.modelContext }); });
      ignoreError(() => { if (navigator.modelContext) found.push({ api: 'navigator.modelContext', ctx: navigator.modelContext }); });
      return found;
    }
    async function toolsOf(entry) {
      const ctx = entry.ctx || {};
      try {
        if (typeof ctx.getTools === 'function') {
          const listed = await ctx.getTools();
          return { list: Array.isArray(listed) ? listed : [], registered: true };
        }
        if (typeof ctx.listTools === 'function') {
          const listed = await ctx.listTools();
          return { list: Array.isArray(listed) ? listed : [] };
        }
        if (Array.isArray(ctx.tools)) return { list: ctx.tools };
        return { list: [] };
      } catch (err) {
        return { error: String(err && err.message ? err.message : err) };
      }
    }
    const entries = contexts();
    if (!entries.length) return { ok: false, reason: 'no_site_tools' };
    if (request.mode !== 'call') {
      const namesOnly = request.mode === 'names';
      const results = await Promise.all(
        entries.map(async (entry) => {
          const got = await toolsOf(entry);
          const tools = [];
          for (const tool of got.list || []) {
            if (!tool || !tool.name) continue;
            const name = String(tool.name);
            if (namesOnly) {
              tools.push(name);
              if (tools.length === 12) break;
            } else {
              tools.push({
                name,
                description: clipText(String(tool.description || ''), 240),
                inputSchema: tool.inputSchema || tool.parameters || null,
              });
            }
          }
          return { entry, tools, error: got.error };
        })
      );
      for (const res of results) {
        if (!res.tools.length) continue;
        if (namesOnly) return { ok: true, names: res.tools };
        return { ok: true, api: res.entry.api, tools: res.tools };
      }
      return { ok: false, reason: results.find((res) => res.error)?.error || 'no_site_tools' };
    }
    let lookupError = '';
    for (const entry of entries) {
      const got = await toolsOf(entry);
      if (got.error) {
        lookupError ||= got.error;
        continue;
      }
      const tool = (got.list || []).find((item) => item && item.name === request.name);
      if (!tool) continue;
      try {
        let value;
        if (got.registered && typeof entry.ctx.executeTool === 'function') value = await entry.ctx.executeTool(tool, request.args || {});
        else if (typeof tool.execute === 'function') value = await tool.execute(request.args || {});
        else if (typeof entry.ctx.callTool === 'function') value = await entry.ctx.callTool(request.name, request.args || {});
        else if (typeof entry.ctx.executeTool === 'function') value = await entry.ctx.executeTool(request.name, request.args || {});
        else return { ok: false, reason: 'not_callable' };
        const text = serializePageValue(value);
        return { ok: true, detail: ${pageTextCapInline('text', ACTION_RESULT_CAP)} };
      } catch (err) {
        return { ok: false, reason: clipText(String(err && err.message ? err.message : err), 300) };
      }
    }
    return { ok: false, reason: lookupError || 'tool_not_found' };
  })()`;
}

export function buildPageScript(code, cap = ACTION_RESULT_CAP) {
  const source = JSON.stringify(String(code ?? ''));
  return `(async () => {
    ${textHelpersSource()}
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction(${source});
      const value = await fn();
      const text = serializePageValue(value);
      return { ok: true, value: capText(text, ${Number(cap)}) };
    } catch (err) {
      return { ok: false, reason: clipText(String(err && err.message ? err.message : err), 500) };
    }
  })()`;
}

export function buildClearRefsScript() {
  return `(() => {
    ${domRoots}
    ${frameDocument}
    ${clearAgyRefs}
    clearAgyRefs(document);
  })()`;
}
