export { startCredentialProxy } from './proxy.ts';
export { isForbiddenAddress } from './address-guard.ts';
export { DEFAULT_ROUTES, matchRoute } from './routes.ts';
export { TokenStore, candidateTokens, DEFAULT_TOKEN_TTL_MS } from './tokens.ts';
export { UsageMeter } from './meter.ts';
export type { Usage } from './meter.ts';
export { CredProxyError } from './types.ts';
export type { AllowedRoute, CredentialProxy, CredentialProxyOptions, EgressAllowlist, ProxyEvent, ProxyRole } from './types.ts';
