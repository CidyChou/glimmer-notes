import { randomUUID } from 'node:crypto'
import { ACTORS, KINDS, PRIORITIES, STATUSES, ValidationError, validateIdea, validateProject } from './schema.mjs'

export const DEFAULT_PROJECT_ID = 'project-default'
const DEFAULT_PROJECT = Object.freeze({
  id: DEFAULT_PROJECT_ID,
  name: '默认项目',
  colorSlot: 1,
  createdAt: 0,
  updatedAt: 0,
  isDefault: true
})

export class ApiError extends Error {
  constructor(statusCode, code, detail) {
    super(code)
    this.name = 'ApiError'
    this.statusCode = statusCode
    this.detail = detail
  }
}

function plainObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'invalid_payload', 'request body must be a JSON object')
  }
  return body
}

function nextTimestamp(previous = 0) {
  return Math.max(Date.now(), previous + 1)
}

function withDefaultProject(projects) {
  return projects.some((project) => project.id === DEFAULT_PROJECT_ID) ? projects : [{ ...DEFAULT_PROJECT }, ...projects]
}

/** Lenient timestamp input: epoch millis, ISO string / YYYY-MM-DD, or null to clear. */
export function parseTime(value, field) {
  if (value === null) return null
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = /^\d+$/.test(value.trim()) ? Number(value) : Date.parse(value)
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
  }
  throw new ApiError(400, 'invalid_payload', `${field} must be epoch milliseconds, an ISO date string, or null`)
}

function oneOf(set, value, field) {
  if (!set.has(value)) throw new ApiError(400, 'invalid_payload', `${field} must be one of: ${[...set].join(', ')}`)
  return value
}

function bool(value) {
  return value === '1' || value === 'true'
}

export function listIdeas(state, query) {
  const projectId = query.get('projectId')
  const kind = query.get('kind')
  const status = query.get('status')
  const priority = query.get('priority')
  const tagId = query.get('tagId')
  const q = (query.get('q') || '').trim().toLowerCase()
  const includeArchived = bool(query.get('includeArchived'))
  const dueBefore = query.get('dueBefore') == null ? null : parseTime(query.get('dueBefore'), 'dueBefore')
  if (kind) oneOf(KINDS, kind, 'kind')
  if (status) oneOf(STATUSES, status, 'status')
  if (priority) oneOf(PRIORITIES, priority, 'priority')
  let limit = query.get('limit') == null ? 500 : Number(query.get('limit'))
  if (!Number.isInteger(limit) || limit < 1) throw new ApiError(400, 'invalid_payload', 'limit must be a positive integer')
  limit = Math.min(limit, 2000)

  const matches = state.ideas.filter((idea) => (
    (includeArchived || idea.archivedAt == null) &&
    (!projectId || idea.projectId === projectId) &&
    (!kind || idea.kind === kind) &&
    (!status || idea.status === status) &&
    (!priority || idea.priority === priority) &&
    (!tagId || idea.tagIds.includes(tagId)) &&
    (dueBefore == null || (idea.dueAt != null && idea.dueAt <= dueBefore)) &&
    (!q || idea.text.toLowerCase().includes(q))
  ))
  return { ideas: matches.slice(0, limit), total: matches.length }
}

function requireIdea(state, id) {
  const idea = state.ideas.find((item) => item.id === id)
  if (!idea) throw new ApiError(404, 'not_found', `idea ${id} does not exist`)
  return idea
}

function resolveProject(state, projectId) {
  const project = withDefaultProject(state.projects).find((item) => item.id === projectId)
  if (!project) throw new ApiError(400, 'unknown_project', `project ${projectId} does not exist`)
  return project
}

function checkTagIds(state, tagIds) {
  if (!Array.isArray(tagIds) || tagIds.some((id) => typeof id !== 'string')) {
    throw new ApiError(400, 'invalid_payload', 'tagIds must be an array of strings')
  }
  const known = new Set(state.tags.map((tag) => tag.id))
  const missing = tagIds.find((id) => !known.has(id))
  if (missing) throw new ApiError(400, 'unknown_tag', `tag ${missing} does not exist`)
  return [...new Set(tagIds)]
}

/** Status/completedAt stay consistent no matter which side sets them. */
function applyStatus(idea, status, now) {
  idea.status = status
  if (status === 'done') idea.completedAt = idea.completedAt ?? now
  else idea.completedAt = null
}

export async function createIdea(store, body, actor) {
  plainObject(body)
  return store.mutate((state) => {
    const now = nextTimestamp()
    const id = body.id === undefined ? `idea-${randomUUID()}` : body.id
    if (typeof id !== 'string' || !id.trim() || id.length > 128) {
      throw new ApiError(400, 'invalid_payload', 'id must be a non-empty string up to 128 characters')
    }
    if (state.ideas.some((item) => item.id === id) || state.tombstones.some((item) => item.id === id)) {
      throw new ApiError(409, 'id_exists', `id ${id} is already used`)
    }
    const project = resolveProject(state, body.projectId ?? DEFAULT_PROJECT_ID)
    const idea = {
      id,
      text: body.text,
      createdAt: now,
      updatedAt: now,
      colorSlot: project.colorSlot,
      projectId: project.id,
      tagIds: body.tagIds === undefined ? [] : checkTagIds(state, body.tagIds),
      pinned: body.pinned === undefined ? false : body.pinned,
      priority: body.priority === undefined ? 'inbox' : oneOf(PRIORITIES, body.priority, 'priority'),
      archivedAt: null,
      kind: body.kind === undefined ? 'idea' : oneOf(KINDS, body.kind, 'kind'),
      status: 'todo',
      dueAt: body.dueAt === undefined ? null : parseTime(body.dueAt, 'dueAt'),
      completedAt: null,
      createdBy: actor,
      updatedBy: actor
    }
    if (body.status !== undefined) applyStatus(idea, oneOf(STATUSES, body.status, 'status'), now)
    const valid = validateIdea(idea)
    return { delta: { ideas: [valid] }, result: valid }
  })
}

export async function updateIdea(store, id, body, actor) {
  plainObject(body)
  return store.mutate((state) => {
    const current = requireIdea(state, id)
    const now = nextTimestamp(current.updatedAt)
    const next = { ...current, tagIds: [...current.tagIds], updatedAt: now, updatedBy: actor }
    if (body.text !== undefined) next.text = body.text
    if (body.projectId !== undefined) {
      const project = resolveProject(state, body.projectId)
      next.projectId = project.id
      next.colorSlot = project.colorSlot
    }
    if (body.tagIds !== undefined) next.tagIds = checkTagIds(state, body.tagIds)
    if (body.pinned !== undefined) next.pinned = body.pinned
    if (body.priority !== undefined) next.priority = oneOf(PRIORITIES, body.priority, 'priority')
    if (body.kind !== undefined) next.kind = oneOf(KINDS, body.kind, 'kind')
    if (body.dueAt !== undefined) next.dueAt = parseTime(body.dueAt, 'dueAt')
    if (body.status !== undefined) applyStatus(next, oneOf(STATUSES, body.status, 'status'), now)
    if (body.archived !== undefined) {
      if (typeof body.archived !== 'boolean') throw new ApiError(400, 'invalid_payload', 'archived must be a boolean')
      next.archivedAt = body.archived ? (current.archivedAt ?? now) : null
    }
    const valid = validateIdea(next)
    return { delta: { ideas: [valid] }, result: valid }
  })
}

export async function deleteIdea(store, id) {
  return store.mutate((state) => {
    const current = requireIdea(state, id)
    const deletedAt = nextTimestamp(current.updatedAt)
    return { delta: { tombstones: [{ id, deletedAt }] }, result: { deleted: true, id, deletedAt } }
  })
}

export function listProjects(state) {
  return { projects: withDefaultProject(state.projects) }
}

export async function createProject(store, body) {
  plainObject(body)
  return store.mutate((state) => {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const projects = withDefaultProject(state.projects)
    const existing = projects.find((project) => project.name === name)
    if (existing) throw new ApiError(409, 'name_exists', `project "${name}" already exists (id ${existing.id})`)
    const now = nextTimestamp()
    const project = validateProject({
      id: body.id === undefined ? `project-${randomUUID()}` : body.id,
      name,
      colorSlot: body.colorSlot === undefined ? projects.length % 7 : body.colorSlot,
      createdAt: now,
      updatedAt: now,
      isDefault: false
    })
    if (projects.some((item) => item.id === project.id)) throw new ApiError(409, 'id_exists', `id ${project.id} is already used`)
    return { delta: { projects: [project] }, result: project }
  })
}

export async function updateProject(store, id, body) {
  plainObject(body)
  return store.mutate((state) => {
    const current = state.projects.find((project) => project.id === id)
    if (!current) {
      if (id === DEFAULT_PROJECT_ID) throw new ApiError(400, 'default_project', 'the default project cannot be edited')
      throw new ApiError(404, 'not_found', `project ${id} does not exist`)
    }
    const next = { ...current, updatedAt: nextTimestamp(current.updatedAt) }
    if (body.name !== undefined) {
      next.name = typeof body.name === 'string' ? body.name.trim() : body.name
      if (withDefaultProject(state.projects).some((project) => project.id !== id && project.name === next.name)) {
        throw new ApiError(409, 'name_exists', `project "${next.name}" already exists`)
      }
    }
    if (body.colorSlot !== undefined) next.colorSlot = body.colorSlot
    const valid = validateProject(next)
    return { delta: { projects: [valid] }, result: valid }
  })
}

export function listTags(state) {
  return { tags: state.tags }
}

export function requestActor(request, auth) {
  if (auth.actor === 'agent') return 'agent'
  const header = String(request.headers['x-glimmer-actor'] || '').toLowerCase()
  return ACTORS.has(header) ? header : 'user'
}

export { ValidationError }
