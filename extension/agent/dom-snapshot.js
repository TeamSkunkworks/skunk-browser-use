/**
 * DOM Snapshot
 * Extracts a reading-order view of the page:
 * - Main/article text first, then the rest of the body
 * - Interactive elements in the viewport, then a short below-fold list
 * - Open shadow roots and same-origin iframes
 */

export function maskSensitiveText(text) {
  if (typeof text !== 'string' || !text) return '';
  if (/^\(filled, \d+ chars\)$/.test(text)) return text;
  return `(filled, ${text.length} chars)`;
}

const AX_ROLES = new Set([
  'link', 'button', 'textbox', 'searchbox', 'heading', 'checkbox', 'radio',
  'combobox', 'menuitem', 'tab', 'listitem', 'switch', 'slider', 'option', 'spinbutton',
]);

export function axStateString(node) {
  const props = node?.properties || [];
  const want = ['disabled', 'checked', 'expanded', 'focused', 'pressed', 'selected'];
  const bits = [];
  for (const name of want) {
    const prop = props.find((item) => item.name === name);
    const value = prop?.value?.value;
    if (value === true || value === 'true') bits.push(name);
  }
  return bits.join(',');
}

export function formatObservationLine(item) {
  const ref = item?.ref ? `[${item.ref}] ` : '';
  const role = item?.role || item?.tag || 'element';
  const name = String(item?.ariaLabel || item?.text || item?.placeholder || item?.name || '').replace(/\s+/g, ' ').slice(0, 80);
  const parts = [`${ref}${role} "${name}"`];
  const rawValue = item?.value;
  const isSensitive = item?.flags?.isPassword || item?.flags?.isPayment || item?.type === 'password';
  if (rawValue && rawValue !== name) {
    const shown = isSensitive ? maskSensitiveText(String(rawValue)) : String(rawValue).slice(0, 80);
    if (shown) parts.push(`value="${shown}"`);
  }
  if (item?.state) parts.push(String(item.state));
  if (item?.region) parts.push(`region=${item.region}`);
  if (!item?.ref && item?.rect && Number.isFinite(item.rect.x)) {
    parts.push(`bounds=${item.rect.x},${item.rect.y},${item.rect.width},${item.rect.height}`);
  }
  if (item?.options?.length) parts.push(`options=${item.options.slice(0, 8).join('|')}`);
  if (item?.inViewport === false) parts.push('(below-fold)');
  return parts.join(' ');
}

function normLabel(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function domLabel(el) {
  return normLabel(el?.ariaLabel || el?.text || el?.placeholder);
}

function controlRole(el) {
  const explicit = String(el?.role || '').toLowerCase();
  if (explicit) return explicit;
  const tag = String(el?.tag || '').toLowerCase();
  const type = String(el?.type || '').toLowerCase();
  if (tag === 'textarea') return 'textbox';
  if (tag === 'select') return 'combobox';
  if (tag === 'button' || tag === 'summary') return 'button';
  if (tag === 'a') return 'link';
  if (tag === 'option') return 'option';
  if (tag === 'input') {
    if (type === 'search') return 'searchbox';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'range') return 'slider';
    if (type === 'number') return 'spinbutton';
    if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
    return 'textbox';
  }
  return tag;
}

function backendId(value) {
  if (value == null || value === '') return '';
  return String(value);
}

function matchObservationElement(pool, used, node, role, name) {
  const available = (el) => el && !used.has(el.ref);
  const nodeId = backendId(node?.backendDOMNodeId);
  if (nodeId) {
    const byNode = pool.find((el) => available(el) && backendId(el.backendDOMNodeId ?? el.backendNodeId) === nodeId);
    if (byNode) return byNode;
  }
  const wanted = normLabel(name);
  if (wanted) {
    const byLabel = pool.find((el) => available(el) && domLabel(el) === wanted);
    if (byLabel) return byLabel;
  } else {
    const byRole = pool.find((el) => available(el) && !domLabel(el) && controlRole(el) === role);
    if (byRole) return byRole;
  }
  return null;
}

export function composeObservation(elements, axResult) {
  const axNodes = axResult?.nodes || [];
  const pool = Array.isArray(elements) ? elements.slice() : [];
  const used = new Set();
  const rows = [];

  for (const node of axNodes) {
    if (!node || node.ignored) continue;
    const role = node.role?.value || '';
    if (!AX_ROLES.has(role)) continue;
    const name = String(node.name?.value || '');
    if (!name && role !== 'textbox' && role !== 'searchbox') continue;
    const match = matchObservationElement(pool, used, node, role, name);
    if (match?.ref) used.add(match.ref);
    let value = String(node.value?.value || '');
    const isSensitive = match?.flags?.isPassword || match?.flags?.isPayment || match?.type === 'password' || role === 'password';
    if (isSensitive && value) {
      value = maskSensitiveText(value);
    }
    rows.push({
      ref: match?.ref,
      role,
      text: name,
      value,
      state: axStateString(node),
      rect: match?.rect,
      region: match?.region,
      inViewport: match ? match.inViewport : true,
      flags: match?.flags,
      type: match?.type,
      options: match?.options,
    });
  }

  for (const el of pool) {
    if (!el || used.has(el.ref)) continue;
    rows.push(el);
  }

  rows.sort((a, b) => Number(a.inViewport === false) - Number(b.inViewport === false));
  const lines = rows.map((row) => formatObservationLine(row)).join('\n').slice(0, 8000);

  const reading = [];
  for (const node of axNodes) {
    if (!node || node.ignored) continue;
    const role = String(node.role?.value || '').toLowerCase();
    if (role !== 'statictext' && role !== 'heading' && role !== 'paragraph') continue;
    const name = node.name?.value || '';
    if (!name) continue;
    reading.push(name);
    if (reading.join('\n').length > 5000) break;
  }

  return {
    lines,
    readingText: reading.join('\n').slice(0, 5000),
  };
}

/**
 * Returns script string to be injected via CDP Runtime.evaluate
 */
export function getSnapshotScript() {
  return `(${function inPageSnapshot() {
    function asText(str) {
      if (!str || typeof str !== 'string') return '';
      return str;
    }

    function isLaidOut(el, rect) {
      if (!el || el.nodeType !== 1) return false;
      if (typeof el.checkVisibility === 'function') {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        return rect.width > 0 && rect.height > 0;
      }
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      return rect.width > 0 && rect.height > 0;
    }

    function isInViewport(rect) {
      const top = rect.top != null ? rect.top : (rect.y || 0);
      const left = rect.left != null ? rect.left : (rect.x || 0);
      const height = rect.height || 0;
      const width = rect.width || 0;
      const bottom = rect.bottom != null ? rect.bottom : top + height;
      const right = rect.right != null ? rect.right : left + width;
      const vh = window.innerHeight || 800;
      const vw = window.innerWidth || 1280;
      return bottom > 0 && top < vh && right > 0 && left < vw;
    }

    const interactiveQuery = [
      'button',
      'a[href]',
      'input',
      'select',
      'textarea',
      'summary',
      '[role="button"]',
      '[role="link"]',
      '[role="menuitem"]',
      '[role="tab"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="switch"]',
      '[role="searchbox"]',
      '[role="textbox"]',
      '[role="combobox"]',
      '[role="slider"]',
      '[role="spinbutton"]',
      '[role="option"]',
      '[onclick]',
      '[tabindex]:not([tabindex^="-"])',
      '[contenteditable="true"]',
      '[contenteditable=""]',
    ].join(',');

    const MAX_VISIBLE = 80;
    const MAX_BELOW = 20;

    function landmarkOf(el) {
      try {
        if (!el || typeof el.closest !== 'function') return '';
        const node = el.closest('nav, main, article, aside, form, header, footer, [role="navigation"], [role="main"], [role="search"], [role="complementary"], [role="form"], [role="banner"], [role="contentinfo"]');
        if (!node) return '';
        const tag = String(node.tagName || '').toLowerCase();
        const role = node.getAttribute ? (node.getAttribute('role') || '') : '';
        const label = node.getAttribute ? String(node.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
        const kind = role || tag;
        return label ? `${kind} "${label}"` : kind;
      } catch (e) {
        return '';
      }
    }

    function nodeLabel(node) {
      if (!node) return '';
      const raw = typeof node.innerText === 'string' && node.innerText
        ? node.innerText
        : (node.textContent || '');
      return asText(String(raw).replace(/\s+/g, ' ').trim()).slice(0, 80);
    }

    function accessibleName(el, ariaLabel) {
      const labelledBy = asText(el.getAttribute('aria-labelledby') || '').trim();
      if (labelledBy && typeof document.getElementById === 'function') {
        const parts = [];
        const ids = labelledBy.split(/\s+/);
        for (let i = 0; i < ids.length; i += 1) {
          let node = null;
          try { node = document.getElementById(ids[i]); } catch (e) { node = null; }
          const text = nodeLabel(node);
          if (text) parts.push(text);
        }
        if (parts.length) return parts.join(' ').slice(0, 80);
      }
      const explicit = asText(ariaLabel || '').replace(/\s+/g, ' ').trim();
      if (explicit) return explicit.slice(0, 80);
      if (el.labels && el.labels.length) {
        const parts = [];
        for (let i = 0; i < el.labels.length; i += 1) {
          const text = nodeLabel(el.labels[i]);
          if (text) parts.push(text);
        }
        if (parts.length) return parts.join(' ').slice(0, 80);
      }
      let wrapping = null;
      try { wrapping = typeof el.closest === 'function' ? el.closest('label') : null; } catch (e) { wrapping = null; }
      const wrappingText = nodeLabel(wrapping);
      if (wrappingText) return wrappingText;
      const alt = asText(el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
      if (alt) return alt.slice(0, 80);
      const title = asText(el.getAttribute('title') || el.title || '').replace(/\s+/g, ' ').trim();
      if (title) return title.slice(0, 80);
      return '';
    }

    function impliedRole(el, tag, type, role) {
      if (role) return role;
      if (tag === 'textarea') return 'textbox';
      if (tag === 'select') return 'combobox';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'a') return 'link';
      if (tag === 'option') return 'option';
      if (tag === 'input') {
        if (type === 'search') return 'searchbox';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
        return 'textbox';
      }
      const editable = el.getAttribute('contenteditable');
      if (editable === '' || editable === 'true') return 'textbox';
      return role;
    }

    function controlState(el) {
      const bits = [];
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') bits.push('disabled');
      if (el.checked || el.getAttribute('aria-checked') === 'true') bits.push('checked');
      if (el.getAttribute('aria-expanded') === 'true') bits.push('expanded');
      try {
        if (document.activeElement === el) bits.push('focused');
      } catch (e) {}
      if (el.getAttribute('aria-pressed') === 'true') bits.push('pressed');
      if (el.selected || el.getAttribute('aria-selected') === 'true') bits.push('selected');
      return bits.join(',');
    }


    function describe(el, rect, inViewport) {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const explicitRole = (el.getAttribute('role') || '').toLowerCase();
      const role = impliedRole(el, tag, type, explicitRole);
      const href = el.getAttribute('href') || '';
      const name = el.getAttribute('name') || '';
      const id = el.id || '';
      const placeholder = asText(el.getAttribute('placeholder') || '');
      let ariaLabel = asText(el.getAttribute('aria-label') || '');
      const computedName = accessibleName(el, ariaLabel);
      if (computedName) ariaLabel = computedName;

      let text = '';
      if (tag === 'input' || tag === 'textarea') {
        text = asText(el.value || '');
      } else {
        text = asText((el.textContent || '').trim().slice(0, 80));
      }

      const textAndAria = (text + ' ' + ariaLabel + ' ' + placeholder + ' ' + (el.title || '')).toLowerCase();
      const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
      const label = (text + ' ' + ariaLabel).trim();
      const exactSubmit = /^(submit|제출|제출하기)$/i.test(label);
      const isSubmit = type === 'submit' || exactSubmit;
      const isPassword = (type === 'password') || autocomplete.includes('password') || /password|비밀번호/i.test(name + id);
      const isPayment = autocomplete.includes('cc-') || autocomplete.includes('card') || /card|cardnumber|카드번호|cvv|cvc|보안코드|expir|유효기간/i.test(name + id + placeholder);
      if ((isPassword || isPayment) && text) {
        text = '(filled, ' + text.length + ' chars)';
      }
      const isFile = (type === 'file') || /파일\s*첨부|파일\s*선택|업로드|upload|browse file/i.test(textAndAria);
      const isDelete = /삭제|제거|휴지통|delete|remove|destroy|trash/i.test(textAndAria);
      const isEmailSend = /메일\s*발송|이메일\s*전송|send email|메일\s*보내기/i.test(textAndAria);
      const isDownload = el.hasAttribute('download')
        || /\.(zip|pdf|exe|csv|xlsx|tar|dmg)(\?|$)/i.test(href)
        || /^(download|다운로드)$/i.test(label);

      let options;
      if (tag === 'select' && el.options) {
        options = Array.from(el.options).slice(0, 12).map((opt) => asText(String(opt.label || opt.text || opt.value || ''))).filter(Boolean);
      }

      return {
        el,
        tag,
        type,
        role,
        text,
        placeholder,
        ariaLabel,
        href,
        name,
        id,
        inViewport,
        rect: {
          x: Math.round(rect.x || 0),
          y: Math.round(rect.y || 0),
          width: Math.round(rect.width || 0),
          height: Math.round(rect.height || 0),
          centerX: Math.round((rect.x || 0) + (rect.width || 0) / 2),
          centerY: Math.round((rect.y || 0) + (rect.height || 0) / 2),
        },
        flags: {
          isSubmit: Boolean(isSubmit),
          isPassword: Boolean(isPassword),
          isPayment: Boolean(isPayment),
          isFile: Boolean(isFile),
          isDelete: Boolean(isDelete),
          isEmailSend: Boolean(isEmailSend),
          isDownload: Boolean(isDownload),
        },
        options,
        region: landmarkOf(el),
        state: controlState(el),
        value: (tag === 'input' || tag === 'textarea') ? text : '',
      };
    }

    function frameLabel(frame) {
      try {
        if (frame && frame.src) return String(frame.src);
      } catch (e) {}
      try {
        const attr = frame && frame.getAttribute && frame.getAttribute('src');
        if (attr) return String(attr);
      } catch (e) {}
      return 'cross-origin-frame';
    }

    function collectInteractiveElements() {
      const seen = new Set();
      const visibleBucket = [];
      const belowBucket = [];
      const crossOriginFrames = [];
      let omittedVisible = 0;

      function consider(el, offsetX, offsetY) {
        if (!el || el.nodeType !== 1 || seen.has(el)) return;
        seen.add(el);
        let rect;
        try {
          const raw = el.getBoundingClientRect();
          const rawTop = raw.top != null ? raw.top : (raw.y || 0);
          const rawLeft = raw.left != null ? raw.left : (raw.x || 0);
          rect = {
            x: (raw.x || 0) + offsetX,
            y: (raw.y || 0) + offsetY,
            width: raw.width,
            height: raw.height,
            top: rawTop + offsetY,
            left: rawLeft + offsetX,
            bottom: (raw.bottom != null ? raw.bottom : rawTop + (raw.height || 0)) + offsetY,
            right: (raw.right != null ? raw.right : rawLeft + (raw.width || 0)) + offsetX,
          };
        } catch (e) {
          return;
        }
        if (!isLaidOut(el, rect)) {
          if (el.shadowRoot) walkRoot(el.shadowRoot, offsetX, offsetY);
          return;
        }
        const inViewport = isInViewport(rect);
        if (inViewport && visibleBucket.length < MAX_VISIBLE) {
          visibleBucket.push(describe(el, rect, true));
        } else if (!inViewport && belowBucket.length < MAX_BELOW) {
          belowBucket.push(describe(el, rect, false));
        } else if (inViewport) {
          omittedVisible += 1;
        }
        if (el.shadowRoot) walkRoot(el.shadowRoot, offsetX, offsetY);
      }

      function walkRoot(root, offsetX, offsetY) {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        let nodes = [];
        try {
          nodes = Array.from(root.querySelectorAll(interactiveQuery));
        } catch (e) {
          nodes = [];
        }
        for (const el of nodes) {
          consider(el, offsetX || 0, offsetY || 0);
        }
        let frames = [];
        try {
          frames = Array.from(root.querySelectorAll('iframe'));
        } catch (e) {
          frames = [];
        }
        for (const frame of frames) {
          if (!frame || String(frame.tagName || '').toUpperCase() !== 'IFRAME') continue;
          try {
            if (frame.contentDocument) {
              const fr = frame.getBoundingClientRect();
              walkRoot(frame.contentDocument, (offsetX || 0) + fr.x, (offsetY || 0) + fr.y);
            } else {
              crossOriginFrames.push(frameLabel(frame));
            }
          } catch (e) {
            crossOriginFrames.push(frameLabel(frame));
          }
        }
      }

      walkRoot(document, 0, 0);

      return {
        collected: visibleBucket.concat(belowBucket),
        crossOriginFrames,
        omittedVisible,
      };
    }

    function clearAgyRefs(root, seen) {
      if (!root || seen.has(root) || typeof root.querySelectorAll !== 'function') return;
      seen.add(root);
      try {
        root.querySelectorAll('[data-agy-ref]').forEach((el) => el.removeAttribute('data-agy-ref'));
      } catch (e) {}
      let hosts = [];
      try { hosts = Array.from(root.querySelectorAll('*')); } catch (e) {}
      for (const host of hosts) {
        if (host && host.shadowRoot) clearAgyRefs(host.shadowRoot, seen);
      }
      let frames = [];
      try { frames = Array.from(root.querySelectorAll('iframe')); } catch (e) {}
      for (const frame of frames) {
        try {
          if (frame && frame.contentDocument) clearAgyRefs(frame.contentDocument, seen);
        } catch (e) {}
      }
    }

    function renderedText(el) {
      if (!el) return '';
      const raw = typeof el.innerText === 'string' ? el.innerText : '';
      return asText(raw.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, 4000));
    }

    function collectSiteToolNames() {
      const names = [];
      const bags = [];
      try { if (document.modelContext) bags.push(document.modelContext); } catch (e) {}
      try { if (typeof navigator !== 'undefined' && navigator.modelContext) bags.push(navigator.modelContext); } catch (e) {}
      for (const ctx of bags) {
        const list = ctx && Array.isArray(ctx.tools) ? ctx.tools : [];
        for (const tool of list) {
          const name = tool && tool.name ? String(tool.name) : '';
          if (name && names.indexOf(name) === -1) names.push(name);
        }
      }
      return names.slice(0, 12);
    }

    clearAgyRefs(document, new Set());

    const { collected, crossOriginFrames, omittedVisible } = collectInteractiveElements();
    const interactiveList = [];
    let refCounter = 1;
    for (const item of collected) {
      const ref = refCounter++;
      try {
        item.el.setAttribute('data-agy-ref', String(ref));
      } catch (e) {}
      interactiveList.push({
        ref,
        tag: item.tag,
        type: item.type,
        role: item.role,
        text: item.text,
        placeholder: item.placeholder,
        ariaLabel: item.ariaLabel,
        href: item.href,
        name: item.name,
        id: item.id,
        inViewport: item.inViewport,
        rect: item.rect,
        flags: item.flags,
        options: item.options,
        region: item.region || '',
        state: item.state || '',
        value: item.value || '',
      });
    }

    const structureText = interactiveList.map((item) => {
      const where = item.inViewport ? 'visible' : 'below-fold';
      const name = (item.ariaLabel || item.text || item.placeholder || '').slice(0, 60);
      return where + ' ' + (item.role || item.tag) + ' "' + name + '"' + (item.region ? ' region=' + item.region : '');
    }).join('\n');

    let preferred = '';
    try {
      preferred = renderedText(document.querySelector('main, article, [role="main"]'));
    } catch (e) {}

    const bodyText = renderedText(document.body);
    const visibleText = preferred || bodyText;

    const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
    const isLoginUrl = /\/(login|signin|sign-in|auth|log-in)(\/|\?|$)/i.test(window.location.pathname + window.location.search);
    const hasLoginForm = Boolean(document.querySelector('form input[type="password"]'));
    const isLoginWall = (hasPasswordInput && (hasLoginForm || isLoginUrl)) || (hasPasswordInput && /로그인|sign in|log in/i.test(bodyText.slice(0, 500)));

    const belowCount = interactiveList.filter((item) => item.inViewport === false).length;
    const notes = [];
    if (omittedVisible > 0) {
      notes.push(omittedVisible + ' visible interactive elements were omitted from this observation.');
    }
    if (belowCount > 0) {
      notes.push(belowCount + ' interactive elements are below the fold. Scroll to reach them.');
    }

    return {
      url: window.location.href,
      title: document.title || '',
      visibleText,
      structureText,
      interactiveElements: interactiveList,
      overflowNote: notes.join('\n'),
      siteTools: collectSiteToolNames(),
      isLoginWall,
      crossOriginFrames,
      timestamp: Date.now(),
    };
  }})()`;
}
