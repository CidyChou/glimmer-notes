import type { Idea, IdeaActor, IdeaKind, TodoStatus } from '@/types/idea'

export type IdeaAgentFields = Pick<Idea, 'kind' | 'status' | 'dueAt' | 'completedAt' | 'createdBy' | 'updatedBy'>

const KINDS: readonly IdeaKind[] = ['idea', 'todo']
const STATUSES: readonly TodoStatus[] = ['todo', 'doing', 'done']
const ACTORS: readonly IdeaActor[] = ['user', 'agent']

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}

function timestampOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Fills the todo/agent fields that older stored or synced ideas do not have. Safe to call on any
 * record; fields that are already valid are preserved, so data written by the assistant survives
 * a round trip through the app.
 */
export function normalizeIdeaFields(value: Partial<Record<keyof IdeaAgentFields, unknown>>): IdeaAgentFields {
  const createdBy = pick(value.createdBy, ACTORS, 'user')
  return {
    kind: pick(value.kind, KINDS, 'idea'),
    status: pick(value.status, STATUSES, 'todo'),
    dueAt: timestampOrNull(value.dueAt),
    completedAt: timestampOrNull(value.completedAt),
    createdBy,
    updatedBy: pick(value.updatedBy, ACTORS, createdBy)
  }
}

export const NEW_IDEA_FIELDS: IdeaAgentFields = Object.freeze({
  kind: 'idea',
  status: 'todo',
  dueAt: null,
  completedAt: null,
  createdBy: 'user',
  updatedBy: 'user'
})
