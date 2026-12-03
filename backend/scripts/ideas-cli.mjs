#!/usr/bin/env node
// Zero-dependency CLI for the Glimmer Notes single-item API. Meant for the assistant and for scripts.
//
//   export GLIMMER_API_BASE=https://api.cidychou.com
//   export GLIMMER_TOKEN=gna_...            # agent token from backend/scripts/agent-token.mjs
//   # or: export GLIMMER_SPACE_KEY=...      # logs in with the space key instead (session token)
//   node backend/scripts/ideas-cli.mjs help
//
// Everything written through this CLI is stamped createdBy/updatedBy = "agent".
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const HELP = `glimmer ideas CLI  (env: GLIMMER_API_BASE, GLIMMER_TOKEN | GLIMMER_SPACE_KEY)

  list      [--project P] [--kind idea|todo] [--status todo|doing|done] [--priority inbox|urgent|important|quick]
            [--q TEXT] [--archived] [--due-before DATE] [--limit N] [--json]
  get       <id> [--json]
  add       <text> [--project P] [--kind idea|todo] [--priority X] [--status X] [--due DATE] [--pin] [--json]
  update    <id> [--text T] [--project P] [--kind K] [--priority X] [--status X] [--due DATE|none] [--pin|--unpin] [--json]
  done      <id>        mark done (sets completedAt; an idea is promoted to a todo)
  doing     <id>        mark a todo in progress
  reopen    <id>        set status back to todo
  archive   <id> [--undo]
  delete    <id> --yes  permanently delete (leaves a tombstone so synced apps remove it too)
  projects  list | add <name> [--color 0-6] | rename <id|name> <new name>
  tags      list

P = project id or exact name. <id> may be a unique prefix. DATE = YYYY-MM-DD (end of day, local time),
ISO datetime, today, tomorrow, +Nd, or none. Add --json to any command for machine-readable output.`

const FLAG_OPTIONS = {
  json: { type: 'boolean' },
  project: { type: 'string' },
  kind: { type: 'string' },
  status: { type: 'string' },
  priority: { type: 'string' },
  q: { type: 'string' },
  archived: { type: 'boolean' },
  'due-before': { type: 'string' },
  limit: { type: 'string' },
  due: { type: 'string' },
  text: { type: 'string' },
  pin: { type: 'boolean' },
  unpin: { type: 'boolean' },
  undo: { type: 'boolean' },
  yes: { type: 'boolean' },
  color: { type: 'string' },
  help: { type: 'boolean', short: 'h' }
}

export class CliError extends Error {}

export function parseDue(value, now = new Date()) {
  if (value === undefined) return undefined
  const text = String(value).trim().toLowerCase()
  if (text === 'none' || text === 'null' || text === '') return null
  const endOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999).getTime()
  if (text === 'today') return endOfDay(now)
  if (text === 'tomorrow') return endOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))
  const relative = /^\+(\d+)d$/.exec(text)
  if (relative) return endOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + Number(relative[1])))
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) return endOfDay(new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])))
  const parsed = Date.parse(value)
  if (Number.isFinite(parsed)) return parsed
  throw new CliError(`Cannot parse date "${value}" (use YYYY-MM-DD, ISO datetime, today, tomorrow, +Nd or none)`)
}

class Client {
  constructor(env, fetchImpl) {
    this.base = String(env.GLIMMER_API_BASE || '').replace(/\/+$/, '')
    this.token = env.GLIMMER_TOKEN || ''
    this.spaceKey = env.GLIMMER_SPACE_KEY || ''
    this.fetch = fetchImpl
    if (!this.base) throw new CliError('Set GLIMMER_API_BASE (for example https://api.example.com)')
    if (!this.token && !this.spaceKey) throw new CliError('Set GLIMMER_TOKEN (agent token) or GLIMMER_SPACE_KEY')
  }

  async #request(method, path, body, auth = true) {
    const headers = { 'Content-Type': 'application/json', 'X-Glimmer-Actor': 'agent' }
    if (auth) headers.Authorization = `Bearer ${await this.#bearer()}`
    let response
    try {
      response = await this.fetch(`${this.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    } catch (error) {
      throw new CliError(`Cannot reach ${this.base}: ${error.cause?.code || error.message}`)
    }
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const detail = data.message ? `: ${data.message}` : ''
      const error = new CliError(`${method} ${path} failed (${response.status} ${data.error || 'error'})${detail}`)
      error.status = response.status
      throw error
    }
    return data
  }

  async #bearer() {
    if (this.token) return this.token
    if (!this.sessionToken) {
      const login = await this.#request('POST', '/api/auth/login', { key: this.spaceKey }, false)
      this.sessionToken = login.token
    }
    return this.sessionToken
  }

  get(path) { return this.#request('GET', path) }
  post(path, body) { return this.#request('POST', path, body) }
  patch(path, body) { return this.#request('PATCH', path, body) }
  delete(path) { return this.#request('DELETE', path) }
}

function query(params) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== false) search.set(key, String(value))
  const text = search.toString()
  return text ? `?${text}` : ''
}

async function resolveProjectId(client, value) {
  if (value === undefined) return undefined
  const { projects } = await client.get('/api/projects')
  const byId = projects.find((project) => project.id === value)
  if (byId) return byId.id
  const lowered = value.toLowerCase()
  const byName = projects.filter((project) => project.name.toLowerCase() === lowered)
  if (byName.length === 1) return byName[0].id
  const names = projects.map((project) => `${project.name} (${project.id})`).join(', ')
  throw new CliError(`Unknown project "${value}". Known projects: ${names}. Create one with: projects add "<name>"`)
}

async function resolveIdeaId(client, value) {
  if (!value) throw new CliError('Missing <id>')
  try {
    return (await client.get(`/api/ideas/${encodeURIComponent(value)}`)).id
  } catch (error) {
    if (error.status !== 404) throw error
  }
  const { ideas } = await client.get('/api/ideas?includeArchived=true&limit=2000')
  const matches = ideas.filter((idea) => idea.id.startsWith(value) || idea.id.replace(/^idea-/, '').startsWith(value))
  if (matches.length === 1) return matches[0].id
  if (matches.length > 1) throw new CliError(`Id prefix "${value}" is ambiguous (${matches.slice(0, 5).map((idea) => idea.id).join(', ')}…)`)
  throw new CliError(`No idea with id "${value}"`)
}

const PRIORITY_MARK = { inbox: '·', urgent: '!!', important: '!', quick: '~' }

function formatDate(ms) {
  if (ms == null) return ''
  const date = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function formatIdea(idea, projectNames = new Map()) {
  const firstLine = idea.text.split('\n')[0]
  const state = idea.kind === 'todo' ? `todo:${idea.status}` : 'idea'
  const parts = [idea.id, `[${state}]`, PRIORITY_MARK[idea.priority] || '', firstLine]
  const project = projectNames.get(idea.projectId)
  if (project) parts.push(`#${project}`)
  if (idea.dueAt != null) parts.push(`due:${formatDate(idea.dueAt)}`)
  if (idea.archivedAt != null) parts.push('(archived)')
  if (idea.pinned) parts.push('★')
  return parts.filter(Boolean).join('  ')
}

function formatDetail(idea, projectNames) {
  const lines = [
    `id:        ${idea.id}`,
    `kind:      ${idea.kind}   status: ${idea.status}   priority: ${idea.priority}${idea.pinned ? '   pinned' : ''}`,
    `project:   ${projectNames.get(idea.projectId) || idea.projectId}`,
    `due:       ${idea.dueAt == null ? '-' : new Date(idea.dueAt).toISOString()}`,
    `created:   ${new Date(idea.createdAt).toISOString()} by ${idea.createdBy}`,
    `updated:   ${new Date(idea.updatedAt).toISOString()} by ${idea.updatedBy}`
  ]
  if (idea.completedAt != null) lines.push(`completed: ${new Date(idea.completedAt).toISOString()}`)
  if (idea.archivedAt != null) lines.push(`archived:  ${new Date(idea.archivedAt).toISOString()}`)
  lines.push('', idea.text)
  return lines.join('\n')
}

async function projectNameMap(client) {
  const { projects } = await client.get('/api/projects')
  return new Map(projects.map((project) => [project.id, project.name]))
}

/**
 * Runs one CLI invocation. Returns the process exit code. `io.out` / `io.err` receive lines.
 */
export async function run(argv, env = process.env, io = { out: console.log, err: console.error }, fetchImpl = globalThis.fetch) {
  try {
    const { values, positionals } = parseArgs({ args: argv, options: FLAG_OPTIONS, allowPositionals: true })
    const [command, ...args] = positionals
    if (!command || command === 'help' || values.help) {
      io.out(HELP)
      return command || values.help ? 0 : 2
    }
    const client = new Client(env, fetchImpl)
    let names = new Map()
    const loadNames = async () => { if (!values.json) names = await projectNameMap(client) }
    const emit = (data, human) => io.out(values.json ? JSON.stringify(data, null, 2) : human())

    switch (command) {
      case 'list': {
        const projectId = await resolveProjectId(client, values.project)
        const result = await client.get('/api/ideas' + query({
          projectId,
          kind: values.kind,
          status: values.status,
          priority: values.priority,
          q: values.q,
          includeArchived: values.archived,
          dueBefore: values['due-before'] === undefined ? undefined : parseDue(values['due-before']),
          limit: values.limit
        }))
        await loadNames()
        emit(result, () => {
          if (!result.ideas.length) return '(no matching items)'
          return result.ideas.map((idea) => formatIdea(idea, names)).join('\n') +
            (result.total > result.ideas.length ? `\n… ${result.total - result.ideas.length} more (use --limit)` : '')
        })
        return 0
      }
      case 'get': {
        const idea = await client.get(`/api/ideas/${encodeURIComponent(await resolveIdeaId(client, args[0]))}`)
        await loadNames()
        emit(idea, () => formatDetail(idea, names))
        return 0
      }
      case 'add': {
        const text = args.join(' ').trim()
        if (!text) throw new CliError('Usage: add <text> [--project P] [--kind idea|todo] ...')
        const idea = await client.post('/api/ideas', {
          text,
          projectId: await resolveProjectId(client, values.project),
          kind: values.kind,
          priority: values.priority,
          status: values.status,
          dueAt: parseDue(values.due),
          pinned: values.pin ? true : undefined
        })
        await loadNames()
        emit(idea, () => `added ${formatIdea(idea, names)}`)
        return 0
      }
      case 'update':
      case 'done':
      case 'doing':
      case 'reopen':
      case 'archive': {
        const id = await resolveIdeaId(client, args[0])
        let patch
        if (command === 'update') {
          patch = {
            text: values.text,
            projectId: await resolveProjectId(client, values.project),
            kind: values.kind,
            priority: values.priority,
            status: values.status,
            dueAt: parseDue(values.due),
            pinned: values.pin ? true : values.unpin ? false : undefined
          }
          if (Object.values(patch).every((value) => value === undefined)) throw new CliError('Nothing to update; pass at least one flag')
        } else if (command === 'archive') {
          patch = { archived: !values.undo }
        } else {
          patch = { status: command === 'done' ? 'done' : command === 'doing' ? 'doing' : 'todo' }
          // Completing something only makes sense for todos; promote ideas implicitly.
          patch.kind = 'todo'
        }
        const idea = await client.patch(`/api/ideas/${encodeURIComponent(id)}`, patch)
        await loadNames()
        emit(idea, () => `${command === 'update' ? 'updated' : command} ${formatIdea(idea, names)}`)
        return 0
      }
      case 'delete': {
        const id = await resolveIdeaId(client, args[0])
        if (!values.yes) throw new CliError(`Refusing to delete ${id} without --yes`)
        const result = await client.delete(`/api/ideas/${encodeURIComponent(id)}`)
        emit(result, () => `deleted ${id}`)
        return 0
      }
      case 'projects': {
        const [sub = 'list', ...rest] = args
        if (sub === 'list') {
          const { projects } = await client.get('/api/projects')
          emit({ projects }, () => projects.map((project) => `${project.id}  ${project.name}${project.isDefault ? '  (default)' : ''}`).join('\n'))
          return 0
        }
        if (sub === 'add') {
          const name = rest.join(' ').trim()
          if (!name) throw new CliError('Usage: projects add <name> [--color 0-6]')
          const project = await client.post('/api/projects', { name, colorSlot: values.color === undefined ? undefined : Number(values.color) })
          emit(project, () => `added project ${project.id}  ${project.name}`)
          return 0
        }
        if (sub === 'rename') {
          const [target, ...nameParts] = rest
          const name = nameParts.join(' ').trim()
          if (!target || !name) throw new CliError('Usage: projects rename <id|name> <new name>')
          const project = await client.patch(`/api/projects/${encodeURIComponent(await resolveProjectId(client, target))}`, { name })
          emit(project, () => `renamed project ${project.id}  ${project.name}`)
          return 0
        }
        throw new CliError(`Unknown projects subcommand "${sub}"`)
      }
      case 'tags': {
        const { tags } = await client.get('/api/tags')
        emit({ tags }, () => (tags.length ? tags.map((tag) => `${tag.id}  ${tag.name}`).join('\n') : '(no tags)'))
        return 0
      }
      default:
        throw new CliError(`Unknown command "${command}". Run: help`)
    }
  } catch (error) {
    if (error instanceof CliError || error?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || error?.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      io.err(`error: ${error.message}`)
      return 1
    }
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2))
}
