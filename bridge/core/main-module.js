import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function isMainModule(moduleUrl) {
  if (!process.argv[1]) return false;
  const currentPath = fileURLToPath(moduleUrl);
  let modulePath = currentPath;
  try {
    modulePath = fs.realpathSync(currentPath);
  } catch {
    modulePath = currentPath;
  }
  let entryPath;
  try {
    entryPath = fs.realpathSync(process.argv[1]);
  } catch {
    entryPath = path.resolve(process.argv[1]);
  }
  const normalize = (filePath) => {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(entryPath) === normalize(modulePath);
}
