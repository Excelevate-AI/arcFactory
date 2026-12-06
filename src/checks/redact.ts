const MASK = '[REDACTED]';

/** Mask common secret shapes. Applied to every excerpt before it leaves the runner. */
export function redactSecrets(text: string): string {
  return text
    // PEM private key blocks; an unterminated block (truncated tail) is masked to the end.
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, MASK)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, MASK)
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, MASK)
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, `$1 ${MASK}`)
    .replace(/\b(password|passwd|token|secret|api[_-]?key)(\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;&]+)/gi, `$1$2${MASK}`);
}
