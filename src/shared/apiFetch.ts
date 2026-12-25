import { apiOrigin, apiUrl } from './apiOrigin.ts';

const origin = apiOrigin(import.meta.env?.VITE_GODX_API_ORIGIN, import.meta.env?.DEV);

export function apiFetch(path: string, options?: RequestInit): Promise<Response> {
  return globalThis.fetch(apiUrl(path, origin), {
    ...options,
    redirect: 'error',
    credentials: 'same-origin',
  });
}
