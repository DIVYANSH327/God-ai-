// Only deployment configuration selects the backend. Request data never selects an origin.
export function apiOrigin(value?: string, development = false): string {
  const raw = value?.trim();
  if (!raw) return '';
  const url = new URL(raw);
  const loopback = development && url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password ||
      ![url.origin, url.origin + '/'].includes(raw)) {
    throw new Error('VITE_GODX_API_ORIGIN must be a bare HTTPS origin without credentials or a path.');
  }
  return url.origin;
}

export function apiUrl(path: string, origin: string): string {
  if (!path.startsWith('/api/') || /[\\#\r\n]/.test(path)) throw Error('Expected a GOD-X API path');
  const url = new URL(path, origin || 'https://local.invalid');
  if (!url.pathname.startsWith('/api/')) throw Error('Invalid GOD-X API path');
  return origin + url.pathname + url.search;
}
