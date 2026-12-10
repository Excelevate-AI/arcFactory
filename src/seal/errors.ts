/** Failure of a sealing, signing or key-loading step. Messages never carry key material (see `scrub`). */
export class SealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SealError';
  }
}

/**
 * Makes text from a child process or the crypto layer safe to put in an error: long runs of base64 or hex (a key, a
 * ciphertext, a PEM body) and PEM armour lines are replaced, the rest is cut to one short line.
 */
export function scrub(text: string): string {
  const line = text.trim().split(/\r?\n/).find((l) => l.trim() !== '' && !/^-----(BEGIN|END) /.test(l.trim())) ?? '';
  return line.replace(/[A-Za-z0-9+/_=-]{24,}/g, '[redacted]').slice(0, 200).trim();
}
