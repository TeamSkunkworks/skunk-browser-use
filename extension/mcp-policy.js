export function normalizeMcpAllowedHosts(value = []) {
  if (!Array.isArray(value)) throw new Error('allowedHosts는 호스트 이름 배열이어야 합니다.');
  return [...new Set(value.map((host) => {
    if (typeof host !== 'string' || !host || /[\s/\\?#@*%]/u.test(host)) throw new Error('allowedHosts에는 정확한 호스트 이름만 사용할 수 있습니다.');
    let url;
    try { url = new URL(`https://${host}`); } catch (_) { throw new Error('allowedHosts의 호스트 이름이 올바르지 않습니다.'); }
    if (!url.hostname || url.port || url.host !== url.hostname || (host.includes(':') && !/^\[[0-9a-f:.]+\]$/i.test(host))) {
      throw new Error('allowedHosts에는 포트나 URL을 사용할 수 없습니다.');
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) && host !== url.hostname) {
      throw new Error('allowedHosts에는 정확한 IP 주소만 사용할 수 있습니다.');
    }
    if (!url.hostname.startsWith('[')) {
      const hostname = url.hostname.replace(/\.$/, '');
      if (hostname.length > 253 || !hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
        throw new Error('allowedHosts의 호스트 이름이 올바르지 않습니다.');
      }
    }
    return url.hostname.toLowerCase();
  }))];
}
