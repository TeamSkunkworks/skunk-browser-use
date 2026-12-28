import { childTarget, logIgnored } from './cdp-session-manager.js';
import { controlDisabled } from '../snapshot/dom-snapshot.js';
import { dropAimSource, frameOffsetSource, hitTestSource } from '../page-scripts/shared.js';
import { clipText } from '../page-tools.js';
import { findUploadAcceptMismatch, isAbsolutePath, isUploadPathAllowed, normalizeUploadPath, uploadAcceptTokens } from './cdp-upload-utils.js';
import { buildDropTargetScript, buildFileInputScript } from '../page-scripts/upload.js';
import { isContextLostError } from './cdp-operation-utils.js';

const UPLOAD_DIRECTORY_POLL_MS = 25;

function uploadPathBasename(filePath) {
  const trimmed = String(filePath || '').replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function isUploadApplied(result, clean, webkitdirectory) {
  if (!result?.changed || !Number.isFinite(result.count)) return false;
  if (!webkitdirectory) return result.count === clean.length;
  if (result.count <= 0) return false;
  const expectedNames = new Set(clean.map(uploadPathBasename).filter(Boolean));
  if (expectedNames.size === 0) return false;
  const roots = Array.isArray(result.relativeRoots) ? result.relativeRoots : [];
  const attachedRoots = new Set(roots);
  return roots.every((root) => expectedNames.has(root)) && [...expectedNames].every((name) => attachedRoots.has(name));
}

async function uploadFilesReadable(files) {
  if (!files.length) return false;
  for (const file of files) {
    let reader;
    try {
      reader = file.stream().getReader();
      await reader.read();
    } catch {
      return false;
    } finally {
      if (reader) {
        try { await reader.cancel(); } catch {}
      }
    }
  }
  return true;
}

export async function clearFileInput(controller, target, { nodeId, objectId }) {
  await controller.sendCommand(target, 'DOM.setFileInputFiles', { nodeId, files: [] }).catch((err) => {
    if (err?.isDialogOpened) throw err;
    logIgnored(err);
  });
  await controller.sendCommand(target, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: 'function() { if (this.files && this.files.length) this.value = ""; }',
    returnByValue: true,
  }).catch((err) => {
    if (err?.isDialogOpened) throw err;
    logIgnored(err);
  });
}

export async function uploadToDropTarget(controller, scoped, targetObjectId, clean, signal) {
  let tempInputObjectId = '';
  let mainTargetObjectId = '';
  try {
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    if (scoped.contextId) {
      const described = await controller.sendCommand(scoped.target, 'DOM.describeNode', { objectId: targetObjectId }, undefined, { signal }).catch(logIgnored);
      const backendNodeId = described?.node?.backendNodeId;
      if (backendNodeId) {
        const resolved = await controller.sendCommand(scoped.target, 'DOM.resolveNode', { backendNodeId }, undefined, { signal }).catch(logIgnored);
        mainTargetObjectId = resolved?.object?.objectId || '';
      }
    }
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const effectiveTargetObjectId = mainTargetObjectId || targetObjectId;
    const prep = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
      objectId: effectiveTargetObjectId,
      functionDeclaration: `function() {
          ${controlDisabled.toString()}
          if (controlDisabled(this)) return 'disabled';
          const doc = this.ownerDocument || document;
          const input = doc.createElement('input');
          input.type = 'file';
          input.multiple = true;
          return input;
        }`,
      returnByValue: false,
    }, undefined, { signal }).catch((err) => {
      if (err?.isDialogOpened) throw err;
      return null;
    });
    tempInputObjectId = prep?.result?.objectId || '';
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    if (prep?.result?.value === 'disabled') return { ok: false, reason: 'disabled' };
    if (!tempInputObjectId || prep?.result?.subtype === 'null') return { ok: false, reason: 'upload_not_applied' };
    try {
      await controller.sendCommand(scoped.target, 'DOM.setFileInputFiles', { objectId: tempInputObjectId, files: clean }, undefined, { signal });
    } catch (err) {
      if (signal?.aborted) return { ok: false, reason: 'aborted' };
      if (err?.isDialogOpened) throw err;
      return { ok: false, reason: 'upload_not_applied' };
    }
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const checked = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
      objectId: tempInputObjectId,
      functionDeclaration: `async function() {
        ${uploadFilesReadable.toString()}
        const files = this.files;
        return { count: files.length, allReadable: await uploadFilesReadable(files) };
      }`,
      returnByValue: true,
      awaitPromise: true,
    }, undefined, { signal }).catch((err) => {
      if (err?.isDialogOpened) throw err;
      return null;
    });
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const verified = checked?.result?.value;
    if (verified?.count !== clean.length) return { ok: false, reason: 'upload_not_applied' };
    if (!verified.allReadable) return { ok: false, reason: 'file_not_found' };
    const dropped = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
      objectId: effectiveTargetObjectId,
      arguments: [{ objectId: tempInputObjectId }],
      functionDeclaration: `function(tempInput) {
          const attached = Array.from((tempInput && tempInput.files) || []);
          if (attached.length !== ${clean.length}) return { accepted: false, count: attached.length };
          const doc = this.ownerDocument || document;
          const win = doc.defaultView || window;
          ${frameOffsetSource()}
          ${hitTestSource()}
          ${dropAimSource()}
          const aim = findDropPoint(this, frameOffsetOf);
          if (aim.reason) return { accepted: false, dropDispatched: false, blocked: aim.reason };
          const clientX = aim.x;
          const clientY = aim.y;
          const dt = new win.DataTransfer();
          for (const file of attached) dt.items.add(file);
          let activeDrop = null;
          let readBy = '';
          const globalNodes = [win, doc, doc.documentElement, doc.body];
          const noteFilesRead = () => {
            if (!activeDrop) return;
            const fromGlobal = activeDrop.currentTarget !== this && globalNodes.includes(activeDrop.currentTarget);
            if (!fromGlobal) readBy = 'target';
            else if (!readBy) readBy = 'document';
          };
          const dtProto = win.DataTransfer && win.DataTransfer.prototype;
          const filesDesc = dtProto ? Object.getOwnPropertyDescriptor(dtProto, 'files') : null;
          const origFiles = dt.files;
          const origItems = dt.items;
          const ProxyCtor = win.Proxy || Proxy;
          const wrapItem = (item) => {
            if (!item || typeof item !== 'object') return item;
            return new ProxyCtor(item, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (typeof value !== 'function') return value;
                if (prop === 'getAsFile' || prop === 'webkitGetAsEntry') {
                  return (...args) => {
                    if (target.kind === 'file') noteFilesRead();
                    return value.apply(target, args);
                  };
                }
                return value.bind(target);
              },
            });
          };
          const itemsProxy = origItems
            ? (() => {
                const wrapper = {
                  get length() {
                    return origItems.length;
                  },
                  item(index) {
                    return wrapItem(origItems[index]);
                  },
                  add(...args) {
                    return origItems.add(...args);
                  },
                  remove(...args) {
                    return origItems.remove(...args);
                  },
                  clear() {
                    return origItems.clear();
                  },
                  [Symbol.iterator]: function* () {
                    for (let i = 0; i < origItems.length; i += 1) {
                      yield wrapItem(origItems[i]);
                    }
                  },
                };
                for (let i = 0; i < origItems.length; i += 1) {
                  Object.defineProperty(wrapper, i, {
                    enumerable: true,
                    get: () => wrapItem(origItems[i]),
                  });
                }
                return wrapper;
              })()
            : origItems;
          Object.defineProperty(dt, 'files', {
            configurable: true,
            enumerable: true,
            get() {
              noteFilesRead();
              return filesDesc && filesDesc.get ? filesDesc.get.call(this) : origFiles;
            },
          });
          Object.defineProperty(dt, 'items', {
            configurable: true,
            enumerable: true,
            get() {
              return itemsProxy;
            },
          });
          const init = { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX, clientY, view: win };
          this.dispatchEvent(new win.DragEvent('dragenter', init));
          const overEvent = new win.DragEvent('dragover', init);
          this.dispatchEvent(overEvent);
          let dropCanceled = false;
          if (overEvent.defaultPrevented) {
            const dropEvent = new win.DragEvent('drop', init);
            activeDrop = dropEvent;
            try {
              this.dispatchEvent(dropEvent);
            } finally {
              activeDrop = null;
            }
            dropCanceled = dropEvent.defaultPrevented;
          } else {
            this.dispatchEvent(new win.DragEvent('dragleave', init));
          }
          return {
            accepted: Boolean(overEvent.defaultPrevented && dropCanceled && readBy),
            dropDispatched: Boolean(overEvent.defaultPrevented),
            read_by: readBy,
            count: attached.length,
            target: {
              id: this.id || '',
              name: (this.getAttribute && this.getAttribute('name')) || this.name || '',
              ref: (this.getAttribute && this.getAttribute('data-agy-ref')) || '',
            },
          };
        }`,
      returnByValue: true,
      awaitPromise: true,
    }, undefined, { signal }).catch((err) => {
      if (err?.isDialogOpened) throw err;
      return null;
    });
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const result = dropped?.result?.value;
    if (!result) {
      return {
        ok: false,
        reason: 'drop_unverified',
        detail: 'drop dispatch result could not be read; the page may already have processed the files, check the screen before retrying',
      };
    }
    if (result.allReadable === false) return { ok: false, reason: 'file_not_found' };
    if (result.blocked) return { ok: false, reason: result.blocked };
    if (result.count !== clean.length) return { ok: false, reason: 'upload_not_applied' };
    if (!result.accepted) {
      return { ok: false, reason: result.dropDispatched ? 'drop_unverified' : 'drop_not_dispatched' };
    }
    const reported = result.target && typeof result.target === 'object' ? result.target : {};
    const target = {
      id: clipText(reported.id || '', 80),
      name: clipText(reported.name || '', 80),
      ref: reported.ref || '',
    };
    const readBy = result.read_by === 'document' ? 'document' : 'target';
    const reader = readBy === 'document'
      ? `document-level drop listener read ${result.count} file(s), so the target may not be the element that received them`
      : `drop handler read ${result.count} file(s)`;
    return {
      ok: true,
      acceptance_verified: false,
      read_by: readBy,
      detail: `${reader}; acceptance not verified; target ${JSON.stringify(target)}`,
      target,
    };
  } finally {
    if (mainTargetObjectId) {
      await controller.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: mainTargetObjectId }).catch(logIgnored);
    }
    if (tempInputObjectId) {
      await controller.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: tempInputObjectId }).catch(logIgnored);
    }
  }
}

export async function upload(controller, tabId, { ref, path, files, sessionId, frameId, allowedContext, signal } = {}) {
  if (signal?.aborted) return { ok: false, reason: 'aborted' };
  const list = [];
  if (Array.isArray(files)) {
    for (const file of files) list.push(String(file || '').trim());
  }
  if (path) list.push(String(path).trim());
  const clean = list.map(normalizeUploadPath).filter(Boolean);
  if (!ref) return { ok: false, reason: 'missing_ref' };
  if (!clean.length) return { ok: false, reason: 'missing_path' };
  if (clean.some((file) => !isAbsolutePath(file))) return { ok: false, reason: 'absolute_path_required' };
  if (allowedContext !== undefined) {
    if (clean.some((file) => !isUploadPathAllowed(file, { allowedContext }))) {
      return { ok: false, reason: 'path_not_allowed' };
    }
  }
  let expression;
  let dropTargetExpression;
  try {
    expression = buildFileInputScript(ref);
    dropTargetExpression = buildDropTargetScript(ref);
  } catch {
    return { ok: false, reason: 'bad_ref' };
  }
  return controller.withSession(tabId, async (target) => {
    if (sessionId && !frameId) {
      const tree = await controller.sendCommand(childTarget(target, sessionId), 'Page.getFrameTree', {}).catch((err) => {
        if (err?.isDialogOpened) throw err;
        return null;
      });
      frameId = tree?.frameTree?.frame?.id;
      if (!frameId) return { ok: false, reason: 'isolated_world_failed' };
    }
    const scopedResult = await controller.scopeStrict(target, { sessionId, frameId });
    if (!scopedResult.ok) return scopedResult;
    const scoped = scopedResult.scoped;
    let objectId = '';
    let targetObjectId = '';
    let stageId = '';
    let trackerId = '';
    try {
      await controller.sendCommand(scoped.target, 'DOM.getDocument', { depth: 0, pierce: true }, undefined, { signal }).catch(logIgnored);
      if (signal?.aborted) return { ok: false, reason: 'aborted' };
      const evaluated = await controller.sendCommand(scoped.target, 'Runtime.evaluate', {
        expression,
        returnByValue: false,
        awaitPromise: true,
        ...(scoped.contextId ? { contextId: scoped.contextId } : {}),
      }, undefined, { signal });
      if (evaluated?.exceptionDetails) return { ok: false, reason: 'not_found' };
      objectId = evaluated?.result?.objectId || '';
      if (signal?.aborted) return { ok: false, reason: 'aborted' };
      if (!objectId || evaluated?.result?.subtype === 'null') {
        const targetEval = await controller.sendCommand(scoped.target, 'Runtime.evaluate', {
          expression: dropTargetExpression,
          returnByValue: false,
          awaitPromise: true,
          ...(scoped.contextId ? { contextId: scoped.contextId } : {}),
        }, undefined, { signal });
        if (targetEval?.exceptionDetails) return { ok: false, reason: 'not_found' };
        targetObjectId = targetEval?.result?.objectId || '';
        if (signal?.aborted) return { ok: false, reason: 'aborted' };
        if (!targetObjectId || targetEval?.result?.subtype === 'null') return { ok: false, reason: 'not_found' };
        return await controller.uploadToDropTarget(scoped, targetObjectId, clean, signal);
      }
      const node = await controller.sendCommand(scoped.target, 'DOM.requestNode', { objectId });
      if (!node?.nodeId) return { ok: false, reason: 'not_found' };
      const inputInfo = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() { ${controlDisabled.toString()} return { multiple: !!this.multiple, webkitdirectory: !!this.webkitdirectory, accept: this.getAttribute("accept") || "", disabled: controlDisabled(this) }; }`,
        returnByValue: true,
      }).catch((err) => {
        if (err?.isDialogOpened) throw err;
        return null;
      });
      const info = inputInfo?.result?.value;
      if (!info) return { ok: false, reason: 'upload_not_applied' };
      if (info.disabled) return { ok: false, reason: 'disabled' };
      if (!info.multiple && clean.length > 1) return { ok: false, reason: 'multiple_not_allowed' };
      if (!info.webkitdirectory && findUploadAcceptMismatch(clean, info.accept)) return { ok: false, reason: 'file_type_not_accepted' };
      if (info.webkitdirectory) {
        const stage = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function() {
              const input = this.ownerDocument.createElement('input');
              input.type = 'file';
              input.webkitdirectory = true;
              input.multiple = this.multiple;
              return input;
            }`,
        });
        stageId = stage?.result?.objectId || '';
        if (!stageId) return { ok: false, reason: 'upload_not_applied' };
      }
      const tracking = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
        objectId: stageId || objectId,
        functionDeclaration: `function() {
            const tracker = { input: this, changed: false };
            tracker.listener = (event) => { if (event.target === this) tracker.changed = true; };
            this.addEventListener('change', tracker.listener, true);
            tracker.cancel = () => { tracker.canceled = true; };
            if (this.webkitdirectory) this.addEventListener('cancel', tracker.cancel, true);
            return tracker;
          }`,
        returnByValue: false,
      });
      trackerId = tracking?.result?.objectId || '';
      if (!trackerId) return { ok: false, reason: 'upload_not_applied' };
      try {
        await controller.sendCommand(scoped.target, 'DOM.setFileInputFiles', {
          ...(stageId ? { objectId: stageId } : { nodeId: node.nodeId }),
          files: clean,
        });
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        return { ok: false, reason: 'not_file_input' };
      }
      const appliedCall = controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
        objectId: trackerId,
        arguments: [{ value: Boolean(stageId) }, { value: uploadAcceptTokens(info.accept) }],
        functionDeclaration: `async function(staged, tokens) {
            ${uploadFilesReadable.toString()}
            const input = this.input;
            if (staged) {
              const deadline = Date.now() + ${controller.uploadDirectoryWaitMs};
              while (!this.changed && !this.canceled && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, ${UPLOAD_DIRECTORY_POLL_MS}));
              }
            }
            if (staged && !this.changed) return { changed: false };
            const files = input.files;
            if (staged) {
              this.files = files;
              const relativeRoots = new Set();
              const unrestricted = !tokens.length || tokens.includes('*/*');
              for (const file of files) {
                relativeRoots.add(file.webkitRelativePath.split('/')[0] || file.name);
                if (!unrestricted) {
                  const name = file.name.toLowerCase();
                  const type = file.type.toLowerCase();
                  if (!tokens.some((token) => token.startsWith('.') ? name.endsWith(token)
                    : token.endsWith('/*') ? type.startsWith(token.slice(0, -1)) : type === token)) {
                    return { typeRejected: true };
                  }
                }
              }
              return { count: files.length, relativeRoots: [...relativeRoots], changed: true };
            }
            return {
              count: files.length,
              allReadable: await uploadFilesReadable(files),
              changed: this.changed,
              target: { id: input.id || '', name: input.name || '', ref: input.getAttribute('data-agy-ref') || '' },
            };
          }`,
        returnByValue: true,
        awaitPromise: true,
      }).catch((err) => {
        if (err?.isDialogOpened) throw err;
        return null;
      });
      const applied = await new Promise((resolve, reject) => {
        if (!signal) {
          appliedCall.then(resolve, reject);
          return;
        }
        if (signal.aborted) {
          controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
            objectId: trackerId,
            functionDeclaration: 'function() { this.canceled = true; }',
          }).catch(logIgnored);
          resolve({ __aborted: true });
          return;
        }
        const onAbort = () => {
          controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
            objectId: trackerId,
            functionDeclaration: 'function() { this.canceled = true; }',
          }).catch(logIgnored);
          resolve({ __aborted: true });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        appliedCall.then(
          (value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
      if (applied?.__aborted || signal?.aborted) {
        if (!stageId) await controller.clearFileInput(scoped.target, { nodeId: node.nodeId, objectId });
        return { ok: false, reason: 'aborted' };
      }
      const result = applied?.result?.value;
      if (result?.typeRejected) return { ok: false, reason: 'file_type_not_accepted' };
      if (!isUploadApplied(result, clean, info.webkitdirectory)) {
        if (!stageId) await controller.clearFileInput(scoped.target, { nodeId: node.nodeId, objectId });
        return { ok: false, reason: 'upload_not_applied' };
      }
      if (stageId) {
        const committed = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId,
          arguments: [{ objectId: trackerId }, { value: info.accept }, { value: clean.length }],
          functionDeclaration: `async function(tracker, accept, requestedCount) {
              ${controlDisabled.toString()}
              ${uploadFilesReadable.toString()}
              const files = tracker.files;
              if (!await uploadFilesReadable(files)) return { reason: 'file_not_found' };
              if (!this.isConnected || this.type !== 'file' || !this.webkitdirectory
                || (!this.multiple && requestedCount > 1)
                || (this.getAttribute('accept') || '') !== accept) return { reason: 'upload_not_applied' };
              if (controlDisabled(this)) return { reason: 'disabled' };
              const target = { id: this.id || '', name: this.name || '', ref: this.getAttribute('data-agy-ref') || '' };
              this.files = files;
              this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              this.dispatchEvent(new Event('change', { bubbles: true }));
              return { target };
            }`,
          returnByValue: true,
          awaitPromise: true,
        });
        const outcome = committed?.result?.value;
        if (!outcome?.target) return { ok: false, reason: outcome?.reason || 'upload_not_applied' };
        result.target = outcome.target;
        result.allReadable = true;
      }
      if (result.allReadable !== true) {
        await controller.clearFileInput(scoped.target, { nodeId: node.nodeId, objectId });
        return { ok: false, reason: 'file_not_found' };
      }
      const reported = result.target && typeof result.target === 'object' ? result.target : {};
      const target = {
        id: clipText(reported.id || '', 80),
        name: clipText(reported.name || '', 80),
        ref: reported.ref || '',
      };
      return { ok: true, detail: `uploaded ${result.count} file(s); change input ${JSON.stringify(target)}`, target };
    } catch (err) {
      if (signal?.aborted) return { ok: false, reason: 'aborted' };
      if (err?.isDialogOpened) throw err;
      if (isContextLostError(err)) return { ok: false, reason: 'context_destroyed' };
      return { ok: false, reason: 'not_found' };
    } finally {
      if (trackerId) {
        await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId: trackerId,
          functionDeclaration: `function() {
              this.input.removeEventListener('change', this.listener, true);
              this.input.removeEventListener('cancel', this.cancel, true);
            }`,
        }).catch(logIgnored);
        await controller.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: trackerId }).catch(logIgnored);
      }
      if (stageId) await controller.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: stageId }).catch(logIgnored);
      if (objectId) await controller.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId }).catch(logIgnored);
      if (targetObjectId) await controller.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: targetObjectId }).catch(logIgnored);
    }
  });
}
