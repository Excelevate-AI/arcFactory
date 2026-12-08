import { redact } from '../packet/redact.ts';

/**
 * Mask secrets in a check's output excerpt before it is recorded in a receipt. There is one rule list for the whole
 * system: `packet/redact.ts` (`REDACTION_RULES`). That file has no imports, so `checks` can use it without a cycle.
 */
export function redactSecrets(text: string): string {
  return redact(text).text;
}
