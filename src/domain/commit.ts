// One definition of "a full git commit id". Git repositories use SHA-1 (40 hex) or SHA-256 (64 hex) object ids;
// nothing in arcFactory may assume one of them. Any other length is not a commit id.

/** Regular-expression source for a full commit id, for embedding in a larger pattern (no anchors, no capture group). */
export const COMMIT_ID_SOURCE = '(?:[0-9a-f]{64}|[0-9a-f]{40})';

/** One `git ls-tree -z` record: mode, type, object id, tab, path. */
export const TREE_ENTRY = new RegExp(`^(\\d{6}) (\\w+) (${COMMIT_ID_SOURCE})\\t([\\s\\S]+)$`);

/** The first line `git cat-file --batch` prints for a blob: object id, type, size. */
export const BLOB_HEADER = new RegExp(`^(${COMMIT_ID_SOURCE}) blob (\\d+)$`);

const COMMIT_ID = new RegExp(`^${COMMIT_ID_SOURCE}$`);

/** True for exactly 40 or 64 lowercase hex characters. */
export function isCommitId(value: unknown): value is string {
  return typeof value === 'string' && COMMIT_ID.test(value);
}
