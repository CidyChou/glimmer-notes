import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { collapseDemoSeedDuplicates } from './demoSeeds.mjs'
import { LEGACY_SHAPE, STORE_SCHEMA_VERSION, validateStoredState, validateSyncPayload } from './schema.mjs'

export const EMPTY_STATE = Object.freeze({ schemaVersion: STORE_SCHEMA_VERSION, ideas: [], projects: [], tags: [], tombstones: [] })

function chooseNewest(records, timestampField) {
  const result = new Map()
  for (const record of records) {
    const existing = result.get(record.id)
    if (!existing || record[timestampField] > existing[timestampField]) {
      result.set(record.id, record)
    }
  }
  return result
}

const V4_INHERITED_FIELDS = ['kind', 'status', 'dueAt', 'completedAt', 'createdBy']

/**
 * Like chooseNewest, but when the winning idea came from an older client that does not know about the
 * v4 fields (kind/status/dueAt/completedAt/createdBy), keep those fields from the losing copy so that an
 * old app editing text or priority cannot silently turn a todo back into a plain idea.
 */
function chooseNewestIdeas(records) {
  const winners = new Map()
  const losers = new Map()
  for (const record of records) {
    const existing = winners.get(record.id)
    if (!existing) {
      winners.set(record.id, record)
    } else if (record.updatedAt > existing.updatedAt) {
      winners.set(record.id, record)
      losers.set(record.id, existing)
    } else if (!losers.has(record.id) || record.updatedAt > losers.get(record.id).updatedAt) {
      losers.set(record.id, record)
    }
  }
  for (const [id, winner] of winners) {
    const loser = losers.get(id)
    if (!winner[LEGACY_SHAPE] || !loser || loser[LEGACY_SHAPE]) continue
    const inherited = { ...winner }
    for (const field of V4_INHERITED_FIELDS) inherited[field] = loser[field]
    winners.set(id, inherited)
  }
  return winners
}

export function mergeStates(serverState, clientState) {
  const server = validateSyncPayload(serverState)
  const client = validateSyncPayload(clientState)
  const ideas = chooseNewestIdeas([...server.ideas, ...client.ideas])
  const projects = chooseNewest([...(server.projects || []), ...(client.projects || [])], 'updatedAt')
  const tags = chooseNewest([...(server.tags || []), ...(client.tags || [])], 'updatedAt')
  const tombstones = chooseNewest([...server.tombstones, ...client.tombstones], 'deletedAt')
  const ids = new Set([...ideas.keys(), ...tombstones.keys()])
  const mergedIdeas = []
  const mergedTombstones = []

  for (const id of ids) {
    const idea = ideas.get(id)
    const tombstone = tombstones.get(id)
    if (tombstone && (!idea || tombstone.deletedAt >= idea.updatedAt)) {
      mergedTombstones.push(tombstone)
    } else if (idea) {
      mergedIdeas.push(idea)
    }
  }

  // Collapse demo notes re-seeded with different random IDs (same text, many ids).
  const collapsed = collapseDemoSeedDuplicates(mergedIdeas, mergedTombstones)

  collapsed.ideas.sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
  collapsed.tombstones.sort((left, right) => right.deletedAt - left.deletedAt || left.id.localeCompare(right.id))
  const tombstoneById = chooseNewest(collapsed.tombstones, 'deletedAt')
  const mergedProjects = [...projects.values()].filter((project) => {
    const tombstone = tombstoneById.get(project.id)
    return !tombstone || tombstone.deletedAt < project.updatedAt
  })
  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    ideas: collapsed.ideas,
    projects: mergedProjects,
    tags: [...tags.values()],
    tombstones: collapsed.tombstones
  }
}

export class JsonSyncStore {
  constructor(filePath) {
    this.filePath = filePath
    this.state = { ...EMPTY_STATE, ideas: [], projects: [], tags: [], tombstones: [] }
    this.writeQueue = Promise.resolve()
  }

  async init() {
    await mkdir(path.dirname(this.filePath), { recursive: true })
    try {
      const raw = await readFile(this.filePath, 'utf8')
      this.state = validateStoredState(JSON.parse(raw))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      await this.persist()
    }
    return this.read()
  }

  read() {
    return structuredClone(this.state)
  }

  async merge(clientState) {
    this.state = mergeStates(this.state, clientState)
    await this.persist()
    return this.read()
  }

  /**
   * Read-modify-write helper for the single-item REST API. `build` receives a snapshot and returns
   * `{ delta, result }`; the delta is merged with exactly the same rules as /api/sync, so sync clients
   * see REST writes. There is no await between the snapshot and the in-memory merge, which keeps
   * concurrent requests from losing each other's updates.
   */
  async mutate(build) {
    const { delta, result } = build(this.read())
    this.state = mergeStates(this.state, {
      ideas: [],
      projects: [],
      tags: [],
      tombstones: [],
      ...delta
    })
    await this.persist()
    return result
  }

  async persist() {
    const snapshot = JSON.stringify(this.state, null, 2) + '\n'
    const tempFile = `${this.filePath}.tmp-${process.pid}`
    this.writeQueue = this.writeQueue.then(async () => {
      await writeFile(tempFile, snapshot, { mode: 0o600 })
      await rename(tempFile, this.filePath)
    })
    await this.writeQueue
  }
}
