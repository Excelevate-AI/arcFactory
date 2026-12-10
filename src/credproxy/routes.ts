// Adapted from VeriFact (MIT, same author). See NOTICE.
import type { AllowedRoute } from './types.ts';

export const DEFAULT_ROUTES: readonly AllowedRoute[] = [
  { method: 'POST', path: '/v1/messages', billable: true },
  { method: 'POST', path: '/v1/messages/count_tokens', billable: false },
];

/**
 * The allowed route that a request matches, or null. Only an exact method and path may carry the host credential, with an optional simple query such as
 * `?beta=true`. Any `..`, percent-encoded dot, backslash, fragment or other path is refused before anything is sent upstream.
 */
export function matchRoute(method: string | undefined, target: string, routes: readonly AllowedRoute[]): AllowedRoute | null {
  if (method === undefined) return null;
  if (target.includes('..') || /%2e/i.test(target) || target.includes('\\') || target.includes('#')) return null;
  const q = target.indexOf('?');
  const path = q === -1 ? target : target.slice(0, q);
  const query = q === -1 ? '' : target.slice(q + 1);
  if (!/^[A-Za-z0-9_.=&-]*$/.test(query)) return null;
  return routes.find((r) => r.method === method && r.path === path) ?? null;
}
