// Fictional "private-document assistant" project map, shared by plan tests and other modules' tests.
// Everything here is synthetic. Identity and tenant boundary (S1) precede the answer UI (S4).
import type { AcceptanceItem, ProjectMap, Slice } from '../../src/domain/types.ts';

export const OWNER = 'richard';

export function slice(overrides: Partial<Slice> & { id: string }): Slice {
  return {
    title: `Slice ${overrides.id}`,
    goal: `Goal of ${overrides.id}`,
    dependsOn: [],
    acceptanceIds: [],
    allowedPaths: [`src/${overrides.id.toLowerCase()}/`],
    allowedData: [],
    checkIds: [],
    owner: OWNER,
    ...overrides,
  };
}

export function acceptance(id: string, text: string, checkIds: string[]): AcceptanceItem {
  return { id, text, checkIds };
}

/** A fresh, valid, unapproved Product map at revision 1. Each call returns an independent copy. */
export function privateDocAssistantMap(overrides: Partial<ProjectMap> = {}): ProjectMap {
  const map: ProjectMap = {
    projectId: 'private-doc-assistant',
    revision: 1,
    job: 'build',
    size: 'product',
    outcome: 'A signed-in user asks a question about their team\'s private documents and gets an answer with a verifiable citation.',
    constraints: ['Synthetic documents only', 'No production access', 'Read-only citation endpoint'],
    trustBoundaries: ['Identity provider to API', 'Tenant (team) boundary around every document read'],
    acceptance: [
      acceptance('AC-1', 'A request without a valid identity token is rejected.', ['CHK-identity']),
      acceptance('AC-2', 'A user from another team receives no excerpt and no document title (denial case).', ['CHK-tenant-denial']),
      acceptance('AC-3', 'A permitted read returns the excerpt with a citation that resolves to the source document.', ['CHK-citation']),
      acceptance('AC-4', 'The answer screen shows the answer and its citation, and shows an empty state for a denied read.', ['CHK-answer-ui']),
    ],
    slices: [
      slice({
        id: 'S1', title: 'Identity and tenant boundary', goal: 'Authenticate requests and scope every read to the caller\'s team.',
        acceptanceIds: ['AC-1', 'AC-2'], allowedPaths: ['src/auth/', 'test/auth/'], checkIds: ['CHK-identity', 'CHK-tenant-denial'],
      }),
      slice({
        id: 'S2', title: 'Document store', goal: 'Store synthetic documents with a team owner.',
        dependsOn: ['S1'], allowedPaths: ['src/store/', 'test/store/'], allowedData: ['synthetic-documents'], checkIds: ['CHK-tenant-denial'],
      }),
      slice({
        id: 'S3', title: 'Citation endpoint', goal: 'Read-only endpoint returning an excerpt and its citation.',
        dependsOn: ['S1', 'S2'], acceptanceIds: ['AC-3'], allowedPaths: ['src/api/', 'test/api/'], allowedData: ['synthetic-documents'], checkIds: ['CHK-citation'],
      }),
      slice({
        id: 'S4', title: 'Answer UI', goal: 'Screen showing the answer, its citation and the denied empty state.',
        dependsOn: ['S3'], acceptanceIds: ['AC-4'], allowedPaths: ['src/ui/', 'test/ui/'], checkIds: ['CHK-answer-ui'],
      }),
    ],
    approval: null,
  };
  return { ...map, ...overrides };
}
