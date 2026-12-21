const MAX_STEPS = 100;
export const REPLAY_PATH_VERSION = 2;
const ELEMENT_ACTIONS = new Set(['click', 'double_click', 'right_click', 'hover', 'type']);
const SENSITIVE_URL_SEGMENT = /(?:^|[^a-z0-9])(?:reset(?:password)?|password(?:reset)?|forgot(?:password)?|setpassword|recover(?:y)?|verify|verification|confirm(?:ation)?|activate|activation|invite|invitation|join|signup|sign[^a-z0-9]up|register|registration|unsubscribe|magic[^a-z0-9]?link|token|auth|oauth|sso)(?:$|[^a-z0-9])/i;
const OPAQUE_URL_SEGMENT = /^(?:[a-fA-F0-9]{24,}|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}|(?=[A-Za-z0-9_+\/-]*[A-Za-z])(?=[A-Za-z0-9_+\/-]*\d)(?=[A-Za-z0-9_+\/=-]*[A-Z+\/=])[A-Za-z0-9_+\/-]{32,}={0,2})$/;
export const MASKED_REPLAY_VALUE = /•••|\(filled, \d+ chars\)|^[*•●·∙]+$/;

function cleanReplayContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return context || null;
  const cleaned = { ...context };
  for (const key of ['head', 'tail', 'idText']) {
    if (typeof cleaned[key] === 'string' && MASKED_REPLAY_VALUE.test(cleaned[key])) delete cleaned[key];
  }
  return cleaned;
}

function replayContextIdentity(context) {
  const cleaned = cleanReplayContext(context);
  if (!cleaned || typeof cleaned !== 'object') return cleaned;
  if (typeof cleaned.idText === 'string') return { kind: cleaned.kind, text: cleaned.idText };
  if (typeof cleaned.text === 'string') {
    let text = cleaned.text;
    if (cleaned.kind === 'group') {
      text = text.slice(0, 30);
      const last = text.charCodeAt(text.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    }
    return { kind: cleaned.kind, text };
  }
  return cleaned;
}

function replayRegionIdentity(region) {
  try {
    const parts = JSON.parse(region);
    if (!Array.isArray(parts)) return region;
    return JSON.stringify(parts.map((part, index) => index === 1 ? replayContextIdentity(part) : part));
  } catch {
    return region;
  }
}

function replayIdentityObject(identity) {
  if (!identity) return null;
  return { ...identity, region: replayRegionIdentity(identity.region) };
}

function replayIdentityKey(identity) {
  const normalized = replayIdentityObject(identity);
  return normalized ? JSON.stringify(normalized) : null;
}

function cleanReplayRegion(region) {
  try {
    const parts = JSON.parse(region);
    if (!Array.isArray(parts)) return region;
    return JSON.stringify(parts.map((part, index) => index === 1 ? cleanReplayContext(part) : part));
  } catch {
    return region;
  }
}

const FRAME_FALLBACK_TARGET = { role: 'frame', name: 'frame', label: '', region: '[]', type: '', href: '' };

function isFrameElement(element) {
  return Boolean(element?.frameId || element?.framePath || element?.sessionId);
}

function buildReplayIdentity(element) {
  if (!element || element.flags?.disabled || element.disabled || String(element.state || '').split(/\s+/).includes('disabled')) return null;
  const role = element.role || element.tag || '';
  const name = element.ariaLabel || element.placeholder || element.text || element.name || '';
  if (!role || !name || name.length > 300 || MASKED_REPLAY_VALUE.test(name)) return null;
  const href = element.href ? safeUrl(element.href) : '';
  if (element.href && !href) return null;
  return { role, name, label: element.ariaLabel || '', region: JSON.stringify([element.region || '', cleanReplayContext(element.context || null)]), type: element.type || '', href };
}

export function replayIdentity(element) {
  if (isFrameElement(element)) return null;
  return buildReplayIdentity(element);
}

function isSensitiveUrlPart(part, checkSensitiveWords, ignoreCase = false) {
  const decoded = decodeURIComponent(part);
  const opaque = (segment) => OPAQUE_URL_SEGMENT.test(ignoreCase ? segment.toUpperCase() : segment);
  return decoded.split(/[^A-Za-z0-9_+/=-]+/).some(opaque) ||
    decoded.split(/[\/\\;]/).some((segment) => (checkSensitiveWords && SENSITIVE_URL_SEGMENT.test(segment)) ||
      segment.split(/[^A-Za-z0-9_+=-]+/).some(opaque));
}

function someDecoded(value, rejects) {
  try {
    while (true) {
      if (rejects(value)) return true;
      if (!value.includes('%')) return false;
      value = decodeURIComponent(value);
    }
  } catch { return true; }
}

function rawUrlPath(value) {
  const withoutQuery = value.split(/[?#]/, 1)[0];
  const authorityMatch = /^(?:[a-z][a-z\d+.-]*:)?[/\\]{2}[^/\\]*(.*)/i.exec(withoutQuery);
  if (authorityMatch) return authorityMatch[1];
  return withoutQuery.replace(/^[a-z][a-z\d+.-]*:/i, '');
}

function isUnsafeUrl(url, rawPath = '', checkSensitiveWords = true) {
  return !['http:', 'https:', 'about:'].includes(url.protocol) ||
    Boolean(url.username || url.password || url.search || url.hash) ||
    url.hostname.split('.').some((label) => label.startsWith('xn--') || isSensitiveUrlPart(label, true, true)) ||
    url.pathname.split('/').some((part) => isSensitiveUrlPart(part, checkSensitiveWords)) ||
    rawPath.split(/[/\\]/).some((part) => isSensitiveUrlPart(part, checkSensitiveWords));
}

function explicitUrl(value) {
  return new URL(value.startsWith('//') ? `https:${value}` : value);
}

function safeUrl(value) {
  if (typeof value !== 'string' || someDecoded(value, (candidate) => isUnsafeUrl(explicitUrl(candidate), rawUrlPath(candidate)))) return null;
  return explicitUrl(value).href;
}

function containsUnsafeUrlText(value, base) {
  const baseUrl = new URL(base === 'about:blank' ? 'https://replay.invalid/' : base);
  const unsafeToken = (token) => isUnsafeUrl(new URL(token, baseUrl), rawUrlPath(token), !/^\p{L}+$/u.test(token));
  return someDecoded(value, (text) => {
    for (const [chunk] of text.matchAll(/[^\s"'`<>]+/gu)) {
      if (unsafeToken(chunk)) return true;
      for (const [token] of chunk.matchAll(/[\p{L}\p{M}\p{N}._~!$&*+=:@/?#%\\-]+/gu)) {
        if (token !== chunk && unsafeToken(token)) return true;
      }
      for (const [url] of chunk.matchAll(/(?:[a-z][a-z\d+.-]*:)?[/\\]{2}.+/gi)) {
        if (url !== chunk && unsafeToken(url)) return true;
      }
    }
    return false;
  });
}

export async function replayGuard(snapshot) {
  const url = safeUrl(snapshot?.url);
  if (!url || snapshot.blockingDialog || snapshot.dialogMessage) return null;
  const text = JSON.stringify({ text: snapshot.visibleText || '', elements: (snapshot.interactiveElements || []).map((element) => ({ identity: replayIdentityObject(replayIdentity(element)), flags: element.flags || {}, state: element.state || '' })) });
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return { url, digest: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('') };
}

export function sameReplayGuard(left, right) {
  return Boolean(left && right && left.url === right.url && left.digest === right.digest);
}

function targetStrings(target) {
  const { region, ...fields } = target;
  try {
    const parts = JSON.parse(region);
    return [...Object.values(fields), ...parts.flatMap((part) => part && typeof part === 'object' ? Object.values(part) : part)].filter((part) => typeof part === 'string');
  } catch {
    return Object.values(target).filter((part) => typeof part === 'string');
  }
}

export function captureReplayStep(snapshot, action, index) {
  const kind = action?.action?.toLowerCase();
  if (kind === 'navigate') {
    const url = safeUrl(action.url);
    return url ? { action: { action: kind, url }, target: null } : null;
  }
  if (!ELEMENT_ACTIONS.has(kind) || !action.ref || action.modifiers || action.x != null || action.y != null) return null;
  const element = snapshot.interactiveElements?.find((item) => String(item.ref) === String(action.ref));
  const frameElement = isFrameElement(element);
  const baseTarget = frameElement ? buildReplayIdentity(element) || FRAME_FALLBACK_TARGET : replayIdentity(element);
  if (!baseTarget) return null;
  const target = frameElement ? { ...baseTarget, frame: true } : baseTarget;
  if (!frameElement && snapshot.interactiveElements.filter((item) => replayIdentityKey(replayIdentity(item)) === replayIdentityKey(target)).length !== 1) return null;
  if (kind === 'type' && (typeof action.text !== 'string' || !action.text.trim() || MASKED_REPLAY_VALUE.test(action.text) || targetStrings(target).some((value) => value.includes(action.text)))) return null;
  return { action: { action: kind, ...(kind === 'type' ? { inputSlot: `input_${index + 1}`, append: action.append === true, press_enter: action.press_enter === true } : {}) }, target };
}

export function normalizeReplayPath(path) {
  if (!path || path.version !== REPLAY_PATH_VERSION || !Array.isArray(path.steps) || !path.steps.length || path.steps.length > MAX_STEPS) return null;
  const guard = (value) => typeof value?.url === 'string' && safeUrl(value.url) === value.url && /^[a-f0-9]{64}$/.test(value.digest) ? { url: value.url, digest: value.digest } : null;
  const steps = [];
  for (const step of path.steps) {
    const before = guard(step?.before);
    const after = guard(step?.after);
    const kind = step?.action?.action;
    if (!before || !after) return null;
    if (kind === 'navigate') {
      const url = safeUrl(step.action.url);
      if (!url || step.target != null) return null;
      steps.push({ before, after, action: { action: kind, url }, target: null });
      continue;
    }
    if (!ELEMENT_ACTIONS.has(kind) || !step.target) return null;
    const target = {};
    const region = typeof step.target.region === 'string' ? cleanReplayRegion(step.target.region) : step.target.region;
    for (const key of ['role', 'name', 'label', 'region', 'type', 'href']) {
      const value = key === 'region' ? region : step.target[key];
      if (typeof value !== 'string' || value.length > 1000 || MASKED_REPLAY_VALUE.test(value)) return null;
      target[key] = value;
    }
    if (step.target.frame != null && step.target.frame !== true) return null;
    if (step.target.frame === true) target.frame = true;
    if (containsUnsafeUrlText(target.region, before.url) ||
        targetStrings(target).some((value) => containsUnsafeUrlText(value, before.url))) return null;
    if (!target.role || !target.name) return null;
    if (target.href && safeUrl(target.href) !== target.href) return null;
    const inputSlot = step.action.inputSlot;
    if (kind === 'type' && !/^input_[1-9]\d*$/.test(inputSlot)) return null;
    steps.push({ before, after, action: { action: kind, ...(kind === 'type' ? { inputSlot, append: step.action.append === true, press_enter: step.action.press_enter === true } : {}) }, target });
  }
  return { version: REPLAY_PATH_VERSION, steps };
}

export function replayPathContainsInput(path, inputs) {
  return path.steps.some((step) => {
    const fields = [step.before.url, step.after.url, step.action.url, ...(step.target ? targetStrings(step.target) : [])];
    return fields.some((field) => typeof field === 'string' && inputs.some((input) => field.includes(input)));
  });
}

export function replayInputSlots(path) {
  return [...new Set(normalizeReplayPath(path)?.steps.map((step) => step.action.inputSlot).filter(Boolean) || [])];
}

export function isUsableReplayInput(value) {
  return typeof value === 'string' && value.trim() !== '' && !MASKED_REPLAY_VALUE.test(value);
}

export function replayInputsComplete(path, inputs) {
  return replayInputSlots(path).every((slot) => isUsableReplayInput(inputs?.[slot]));
}

export function resolveReplayAction(step, snapshot, inputs) {
  if (step.action.action === 'navigate') return { ...step.action };
  if (step.target?.frame) return null;
  const targetKey = replayIdentityKey(step.target);
  const matches = (snapshot.interactiveElements || []).filter((element) => replayIdentityKey(replayIdentity(element)) === targetKey);
  if (matches.length !== 1) return null;
  const { inputSlot, ...storedAction } = step.action;
  const action = { ...storedAction, ref: matches[0].ref };
  if (inputSlot) {
    const text = inputs?.[inputSlot];
    if (!isUsableReplayInput(text)) return null;
    action.text = text;
  }
  return action;
}

const SCRIPT_LIMIT_NOTES = [
  '쿼리·해시가 있는 URL, batch, javascript, 지문이 달라진 페이지는 재생과 같이 빠지거나 실패할 수 있습니다.',
  '저장은 스크립트를 실행하지 않으며 통과를 보장하지 않습니다.',
];

const SIMPLE_PLAYWRIGHT_CALLS = {
  click: 'click()',
  double_click: 'dblclick()',
  right_click: "click({ button: 'right' })",
  hover: 'hover()',
};
const ROW_SCOPE = 'tr, li, [role="row"], [role="listitem"], article';
const GROUP_SCOPE = 'fieldset, [role="radiogroup"], [role="group"]';

function exactRole(role, name) {
  return `getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(name)}, exact: true })`;
}

function contextToken(value) {
  return typeof value === 'string' && value.length <= 30 && /^[\p{L}\p{N}_]+$/u.test(value) ? value : '';
}

function rowHasTextExpr(text, head, tail) {
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = text.split(/ +/).filter(Boolean).map(escape).join('\\s*');
  const source = `(?<![\\p{L}\\p{N}_])(?:${escape(head)}\\s*${body}\\s*${escape(tail)})(?![\\p{L}\\p{N}_])`;
  return `new RegExp(${JSON.stringify(source)}, 'u')`;
}

function scopeGuard(index, scopeExpr, scopeSelector, noun, target, depth, inner) {
  const head = JSON.stringify(`Replay step ${index} cannot be located unambiguously (role: ${target.role}, name: ${target.name}, ${noun}: `);
  const ambiguous = JSON.stringify(`Replay step ${index} cannot be located unambiguously (role: ${target.role}, name: ${target.name}).`);
  const selector = JSON.stringify(scopeSelector);
  const scopeDepths = `(elements, selector) => elements.map((element) => { let depth = 0; for (let node = element; node; node = node.parentElement) { if (node.matches(selector)) depth += 1; } return depth; })`;
  const targetDepths = `(elements, selector) => elements.map((element) => { let depth = 0; for (let node = element.closest(selector); node; node = node.parentElement) { if (node.matches(selector)) depth += 1; } return depth; })`;
  const prelude = [
    `  const scope_${index} = ${scopeExpr};`,
    `  await scope_${index}.first().waitFor({ state: 'attached', timeout: 5000 }).catch(() => {});`,
    `  let scopeTotal_${index} = await scope_${index}.count();`,
    `  let scopeDepths_${index} = scopeTotal_${index} ? await scope_${index}.evaluateAll(${scopeDepths}, ${selector}) : [];`,
    `  let scopeCount_${index} = scopeDepths_${index}.filter((depth) => depth === ${depth}).length;`,
    `  let targetTotal_${index} = 0;`,
    `  let targetDepths_${index} = [];`,
    `  let targetCount_${index} = 0;`,
    `  let observedSignature_${index} = JSON.stringify([scopeDepths_${index}, targetDepths_${index}]);`,
    `  let stableSince_${index} = Date.now();`,
    `  const observeSince_${index} = stableSince_${index};`,
    `  while (scopeCount_${index} === 1) {`,
    `    if (targetCount_${index} > 1) break;`,
    `    if (targetCount_${index} === 1 && Date.now() - stableSince_${index} >= 2000) break;`,
    `    if (Date.now() - observeSince_${index} >= 10000) break;`,
    `    await new Promise((resolve) => setTimeout(resolve, 100));`,
    `    scopeTotal_${index} = await scope_${index}.count();`,
    `    scopeDepths_${index} = scopeTotal_${index} ? await scope_${index}.evaluateAll(${scopeDepths}, ${selector}) : [];`,
    `    scopeCount_${index} = scopeDepths_${index}.filter((depth) => depth === ${depth}).length;`,
    `    if (scopeCount_${index} !== 1) break;`,
    `    const observedTarget_${index} = scope_${index}.nth(scopeDepths_${index}.findIndex((depth) => depth === ${depth})).${inner};`,
    `    const observedTargetTotal_${index} = await observedTarget_${index}.count();`,
    `    targetDepths_${index} = observedTargetTotal_${index} ? await observedTarget_${index}.evaluateAll(${targetDepths}, ${selector}) : [];`,
    `    targetCount_${index} = targetDepths_${index}.filter((depth) => depth === ${depth}).length;`,
    `    const signature_${index} = JSON.stringify([scopeDepths_${index}, targetDepths_${index}]);`,
    `    if (signature_${index} !== observedSignature_${index} || targetCount_${index} !== 1) {`,
    `      observedSignature_${index} = signature_${index};`,
    `      stableSince_${index} = Date.now();`,
    `    }`,
    `  }`,
    `  if (scopeCount_${index} !== 1) throw new Error(${head} + scopeCount_${index} + ${JSON.stringify(').')});`,
    `  if (targetCount_${index} !== 1 || Date.now() - stableSince_${index} < 2000) throw new Error(${ambiguous});`,
    `  const scopeIndex_${index} = scopeDepths_${index}.findIndex((depth) => depth === ${depth});`,
    `  const target_${index} = scope_${index}.nth(scopeIndex_${index}).${inner};`,
    `  await target_${index}.first().waitFor({ state: 'attached', timeout: 5000 }).catch(() => {});`,
    `  targetTotal_${index} = await target_${index}.count();`,
    `  targetDepths_${index} = targetTotal_${index} ? await target_${index}.evaluateAll(${targetDepths}, ${selector}) : [];`,
    `  targetCount_${index} = targetDepths_${index}.filter((depth) => depth === ${depth}).length;`,
    `  if (targetCount_${index} !== 1) throw new Error(${ambiguous});`,
    `  const targetIndex_${index} = targetDepths_${index}.findIndex((depth) => depth === ${depth});`,
  ];
  return { prelude, expr: `target_${index}.nth(targetIndex_${index})` };
}

function replayLocator(target, index) {
  let parsed = false;
  let context;
  try {
    const parts = JSON.parse(target.region);
    if (Array.isArray(parts)) {
      parsed = true;
      context = parts[1];
    }
  } catch {}
  const inner = exactRole(target.role, target.name);
  const unscoped = `throw new Error(${JSON.stringify(`Replay step ${index} cannot be located unambiguously (role: ${target.role}, name: ${target.name}).`)})`;
  if (!parsed || target.frame || String(target.type || '').toLowerCase() === 'password') return { stop: unscoped };
  if (context == null) return { expr: `page.${inner}` };
  const text = context && typeof context === 'object' && !Array.isArray(context) ? context.text : undefined;
  if (typeof text !== 'string' || text.trim() === '') return { stop: unscoped };
  const depth = Number.isInteger(context.depth) && context.depth >= 1 ? context.depth : 1;
  if (context.kind === 'in') {
    const tail = contextToken(context.tail);
    if (context.clipped && !tail) return { stop: unscoped };
    const hasText = rowHasTextExpr(text, contextToken(context.head), tail);
    const scope = `page.locator(${JSON.stringify(ROW_SCOPE)}).filter({ hasText: ${hasText} })`;
    return scopeGuard(index, scope, ROW_SCOPE, 'rows', target, depth, inner);
  }
  if (context.kind === 'group') {
    if (context.clipped) return { stop: unscoped };
    const named = `{ name: ${JSON.stringify(text)}, exact: true }`;
    const scope = `page.locator(${JSON.stringify(GROUP_SCOPE)}).and(page.getByRole('group', ${named}).or(page.getByRole('radiogroup', ${named})))`;
    return scopeGuard(index, scope, GROUP_SCOPE, 'groups', target, depth, inner);
  }
  return { stop: unscoped };
}

async function appendReplayText(locator, text) {
  const { fillValue, pressEnd } = await locator.evaluate((element, suffix) => {
    element.focus();
    if (element.getRootNode().activeElement !== element) throw new Error('Replay append target could not be focused.');

    if (element.tagName === 'INPUT' && ['date', 'datetime-local', 'month', 'week', 'time', 'color', 'range'].includes(element.type)) {
      const probe = element.cloneNode();
      probe.value = element.value + suffix;
      if (probe.value === '') throw new Error('Replay append value was rejected by the input.');
      return { fillValue: probe.value };
    }
    if (typeof element.selectionStart === 'number') {
      const end = element.value.length;
      element.setSelectionRange(end, end);
    } else if (element.isContentEditable) {
      element.ownerDocument.getSelection()?.collapse(element, element.childNodes.length);
    } else if (element.tagName === 'INPUT') {
      return { pressEnd: true };
    }
    return {};
  }, text);
  if (fillValue !== undefined) {
    await locator.fill(fillValue);
  } else {
    const keyboard = locator.page().keyboard;
    if (pressEnd) await keyboard.press('End');
    await keyboard.insertText(text);
  }
}

export function buildReplayScript(path) {
  const normalized = normalizeReplayPath(path);
  if (!normalized) return null;
  const actionBody = [];
  const emittedSlots = new Set();
  if (normalized.steps[0].action.action !== 'navigate') {
    actionBody.push(`  await page.goto(${JSON.stringify(normalized.steps[0].before.url)});`);
  }
  let stoppedStep = null;
  let hasAppend = false;
  for (const [index, { action, target }] of normalized.steps.entries()) {
    if (action.action === 'navigate') {
      actionBody.push(`  await page.goto(${JSON.stringify(action.url)});`);
      continue;
    }
    const located = replayLocator(target, index);
    if (located.stop) {
      stoppedStep = { step: index, role: target.role, name: target.name };
      actionBody.push(`  ${located.stop};`);
      break;
    }
    if (located.prelude) actionBody.push(...located.prelude);
    const locator = located.expr;
    if (action.action === 'type') {
      emittedSlots.add(action.inputSlot);
      if (action.append) {
        hasAppend = true;
        actionBody.push(`  await appendReplayText(${locator}, ${action.inputSlot});`);
      } else {
        actionBody.push(`  await ${locator}.fill(${action.inputSlot});`);
      }
      if (action.press_enter) actionBody.push(`  await ${locator}.press('Enter');`);
      continue;
    }
    const call = SIMPLE_PLAYWRIGHT_CALLS[action.action];
    if (!call) return null;
    actionBody.push(`  await ${locator}.${call};`);
  }
  const slots = [...emittedSlots];
  const body = [];
  if (slots.length) {
    const maskedReplayValueSource = JSON.stringify(MASKED_REPLAY_VALUE.source).replaceAll('•', '\\u2022');
    body.push(`  const maskedReplayValue = new RegExp(${maskedReplayValueSource});`);
    for (const slot of slots) {
      body.push(`  const ${slot} = inputs?.[${JSON.stringify(slot)}];`);
      body.push(`  if (typeof ${slot} !== 'string' || !${slot}.trim() || maskedReplayValue.test(${slot})) {`);
      body.push(`    throw new Error(${JSON.stringify(`Required replay input "${slot}" is missing or invalid.`)});`);
      body.push('  }');
    }
  }
  body.push(...actionBody);
  const params = slots.length ? 'page, inputs = {}' : 'page';
  return [
    ...SCRIPT_LIMIT_NOTES.map((line) => '// ' + line),
    ...(stoppedStep ? [`// Replay step ${stoppedStep.step}에서 멈춥니다(role: ${stoppedStep.role.replace(/[\r\n\u2028\u2029]+/g, ' ')}, name: ${stoppedStep.name.replace(/[\r\n\u2028\u2029]+/g, ' ')}). 이후 단계는 포함되지 않았습니다.`] : []),
    '',
    `export async function replayActions(${params}) {`,
    ...body,
    '}',
    '',
    ...(hasAppend ? [appendReplayText.toString(), ''] : []),
  ].join('\n');
}

export function replayScriptStoppedStep(path) {
  const normalized = normalizeReplayPath(path);
  if (!normalized) return null;
  for (const [index, { action, target }] of normalized.steps.entries()) {
    if (action.action === 'navigate') continue;
    if (replayLocator(target, index).stop) return { step: index, role: target.role, name: target.name };
  }
  return null;
}
