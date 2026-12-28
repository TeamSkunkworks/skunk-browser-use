import assert from 'node:assert/strict';
import test from 'node:test';
import { isUploadPathAllowed } from '../extension/agent/cdp/cdp-upload-utils.js';

test('upload path mentions require the full filename before a Korean particle', () => {
  for (const [path, suffix] of [['/tmp/a.txt', '\uB85C'], ['C:/tmp/a.txt', '\uB85C'], ['/tmp/\uD68C', '\uC758']]) {
    assert.equal(isUploadPathAllowed(path, { allowedContext: `${path}${suffix}.bak` }), false);
    assert.equal(isUploadPathAllowed(path, { allowedContext: `${path}${suffix}.` }), true);
    assert.equal(isUploadPathAllowed(path, { allowedContext: `${path}${suffix} upload` }), true);
  }
});

test('web URLs do not authorize uploading local or UNC files', () => {
  for (const scheme of ['https', 'http', 'ftp', 'smb', 'custom+scheme']) {
    const allowedContext = `${scheme}://example.com/share/doc.pdf`;
    for (const windowsRuntime of [true, false]) {
      for (const path of ['\\\\example.com\\share\\doc.pdf', '//example.com/share/doc.pdf']) {
        assert.equal(isUploadPathAllowed(path, { allowedContext, windowsRuntime }), false);
        assert.equal(isUploadPathAllowed(path, { allowedContext: `Upload ${path}`, windowsRuntime }), true);
      }
    }
  }
});
