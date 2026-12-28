export function cliNotInstalledStatus({ error, errorKey }) {
  return {
    installed: false,
    loggedIn: false,
    reason: 'notInstalled',
    error,
    ...(errorKey ? { errorKey } : {}),
  };
}

export function classifyCliStatusError(err, { error, errorKey }) {
  if (err?.code === 'cliCleanupFailed') throw err;
  if (err?.code === 'ENOENT') {
    return cliNotInstalledStatus({ error, errorKey });
  }
  return {
    installed: true,
    loggedIn: false,
    reason: err?.code === 'timeout' ? 'timeout' : 'exited',
    error: err?.message,
  };
}
