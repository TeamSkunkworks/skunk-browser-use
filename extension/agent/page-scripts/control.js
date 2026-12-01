import { clearAgyRefs, composePageTextSource } from '../dom-snapshot.js';
import { ignoreErrorSource } from '../ignore-error.js';
import { ACTION_RESULT_CAP, clipText, pageTextCapInline, textHelpersSource } from '../page-tools.js';
import { elementShownSource, findRefSource, sanitizeRef } from './shared.js';
export function buildWaitProbeScript({ ref, text, url, state } = {}) {
  const cleanRef = ref ? String(sanitizeRef(ref)) : '';
  const payload = JSON.stringify({
    ref: cleanRef,
    text: clipText(String(text || ''), 200),
    url: clipText(String(url || ''), 300),
    state: state === 'hidden' ? 'hidden' : 'visible',
  });
  const finder = cleanRef ? findRefSource(cleanRef) : 'function findRef() { return null; }';
  return `(() => {
    const want = ${payload};
    ${finder}
    if (want.url && !String(location.href || '').includes(want.url)) {
      return { matched: false, detail: 'url waiting' };
    }
    ${composePageTextSource()}
    function normalizeText(value) {
      return String(value || '').replace(/\\s+/g, ' ').toLowerCase();
    }
    function safeBodyText(root) {
      if (!root) return '';
      if (!root.childNodes || typeof getComputedStyle !== 'function') return '';
      function walk(node, parentShown = true) {
        if (node.nodeType === 3) return parentShown ? (node.textContent || '') : '';
        if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '')) return '';
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.contentVisibility === 'hidden') return '';
        if (isSensitiveValueControl(node)) {
          if (isEditableElement(node)) return '';
          const actionsOf = (parent) => Array.from(parent.childNodes, (child) => {
            if (child.nodeType !== 1) return '';
            if (isActionControl(child) && !hasInheritedSensitiveAncestor(child)) return '\\n' + walk(child, style.visibility === 'visible');
            return actionsOf(child);
          }).join('');
          return actionsOf(node);
        }
        if (hasInheritedSensitiveAncestor(node)) return '';
        const shown = style.visibility === 'visible';
        if (node.tagName === 'BR') return shown ? '\\n' : '';
        const block = shown && !['inline', 'contents', 'inline-block'].includes(style.display);
        let children = node.childNodes;
        if (node.shadowRoot) {
          children = node.shadowRoot.childNodes;
        } else if (node.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
          const assigned = node.assignedNodes({ flatten: true });
          if (assigned.length) children = assigned;
        }
        if (node.tagName === 'DETAILS' && !node.open) {
          const summary = Array.from(node.children).find((child) => child.tagName === 'SUMMARY');
          children = summary ? [summary] : [];
        }
        return (block ? '\\n' : '') + Array.from(children, (child) => walk(child, shown)).join('') + (block ? '\\n' : '');
      }
      return walk(root);
    }
    function textOk() {
      if (!want.text) return true;
      const needle = normalizeText(want.text);
      let bodyText = '';
      try { bodyText = maskSensitivePlainText(safeBodyText(document.body)); } catch (e) { bodyText = ''; }
      if (normalizeText(bodyText).includes(needle)) return true;
      let composed = '';
      try { composed = composePageText(document); } catch (e) { composed = ''; }
      return normalizeText(composed).includes(needle);
    }
    ${elementShownSource(1)}
    function refOk() {
      if (!want.ref) return true;
      return shown(findRef());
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

export function buildSiteToolScript(mode, name, args) {
  const payload = JSON.stringify({
    mode: mode === 'call' ? 'call' : 'list',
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
    if (request.mode === 'list') {
      const results = await Promise.all(
        entries.map(async (entry) => {
          const got = await toolsOf(entry);
          const tools = [];
          for (const tool of got.list || []) {
            if (!tool || !tool.name) continue;
            tools.push({
              name: String(tool.name),
              description: clipText(String(tool.description || ''), 240),
              inputSchema: tool.inputSchema || tool.parameters || null,
            });
          }
          return { entry, tools, error: got.error };
        })
      );
      for (const res of results) {
        if (res.tools.length) return { ok: true, api: res.entry.api, tools: res.tools };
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

export function buildPageScript(code) {
  const source = JSON.stringify(String(code ?? ''));
  return `(async () => {
    ${textHelpersSource()}
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction(${source});
      const value = await fn();
      const text = serializePageValue(value);
      return { ok: true, value: ${pageTextCapInline('text', ACTION_RESULT_CAP)} };
    } catch (err) {
      return { ok: false, reason: clipText(String(err && err.message ? err.message : err), 500) };
    }
  })()`;
}

export function buildClearRefsScript() {
  return `(() => {
    const clearAgyRefs = ${clearAgyRefs.toString()};
    clearAgyRefs(document, new Set());
  })()`;
}
