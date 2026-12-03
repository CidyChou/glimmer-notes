import http from 'node:http'
import path from 'node:path'
import { AgentTokenRegistry, looksLikeAgentToken } from './lib/agentTokens.mjs'
import { createSessionToken, verifySessionToken } from './lib/auth.mjs'
import {
  ApiError,
  createIdea,
  createProject,
  deleteIdea,
  listIdeas,
  listProjects,
  listTags,
  requestActor,
  updateIdea,
  updateProject
} from './lib/ideasApi.mjs'
import { ValidationError } from './lib/schema.mjs'
import { isValidSpaceKey, normalizeSpaceKey, SpaceRegistry, spaceIdForKey } from './lib/spaces.mjs'

const JSON_LIMIT = 1024 * 1024
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_ATTEMPTS = 30

function json(response, status, body, extraHeaders = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  })
  response.end(JSON.stringify(body))
}

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > JSON_LIMIT) {
      const error = new Error('request body is too large')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    const error = new Error('request body must be valid JSON')
    error.statusCode = 400
    throw error
  }
}

function pathId(raw) {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new ApiError(400, 'invalid_payload', 'malformed id in path')
  }
}

function bearerToken(request) {
  const authorization = request.headers.authorization || ''
  const match = /^Bearer\s+(.+)$/i.exec(authorization)
  return match?.[1] || ''
}

export async function createApiServer(config) {
  const registry = config.registry || new SpaceRegistry(config.dataDir)
  await registry.init()
  const agentTokens = config.agentTokens || new AgentTokenRegistry(config.dataDir)
  const failures = new Map()

  return http.createServer(async (request, response) => {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Glimmer-Actor',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'
    }

    if (request.method === 'OPTIONS') {
      response.writeHead(204, corsHeaders)
      return response.end()
    }

    const url = new URL(request.url || '/', 'http://localhost')
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return json(response, 200, { status: 'ok' }, corsHeaders)
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/login') {
        const ip = request.socket.remoteAddress || 'unknown'
        const now = Date.now()
        const current = failures.get(ip)
        if (current && current.resetAt > now && current.count >= LOGIN_ATTEMPTS) {
          return json(response, 429, { error: 'too_many_attempts' }, {
            ...corsHeaders,
            'Retry-After': String(Math.ceil((current.resetAt - now) / 1000))
          })
        }

        const body = await readJson(request)
        const key = normalizeSpaceKey(body.key ?? body.password)
        if (!isValidSpaceKey(key)) {
          const next = current && current.resetAt > now
            ? { ...current, count: current.count + 1 }
            : { count: 1, resetAt: now + LOGIN_WINDOW_MS }
          failures.set(ip, next)
          return json(response, 400, { error: 'invalid_key', message: 'space key must be 1 to 64 characters' }, corsHeaders)
        }

        const spaceId = spaceIdForKey(key)
        await registry.getStore(spaceId)
        const token = createSessionToken(config.sessionSecret, now, config.sessionTtlSeconds, spaceId)
        return json(response, 200, {
          token,
          expiresAt: now + config.sessionTtlSeconds * 1000,
          spaceKey: key
        }, corsHeaders)
      }

      const bearer = bearerToken(request)
      const auth = looksLikeAgentToken(bearer)
        ? await agentTokens.verify(bearer)
        : verifySessionToken(bearer, config.sessionSecret)
      if (!auth) return json(response, 401, { error: 'unauthorized' }, corsHeaders)
      const isAgentToken = auth.actor === 'agent'
      const store = await registry.getStore(auth.spaceId)

      if (request.method === 'GET' && url.pathname === '/api/auth/session') {
        return json(response, 200, {
          authenticated: true,
          expiresAt: auth.expiresAt ?? null,
          tokenType: isAgentToken ? 'agent' : 'session'
        }, corsHeaders)
      }

      // Agent tokens are limited to the single-item REST API; whole-state sync stays with app sessions.
      if (url.pathname === '/api/sync') {
        if (isAgentToken) return json(response, 403, { error: 'forbidden', message: 'agent tokens cannot use /api/sync' }, corsHeaders)
        if (request.method === 'GET') return json(response, 200, { ...store.read(), serverTime: Date.now() }, corsHeaders)
        if (request.method === 'POST') {
          const merged = await store.merge(await readJson(request))
          return json(response, 200, { ...merged, serverTime: Date.now() }, corsHeaders)
        }
      }

      const actor = requestActor(request, auth)
      const method = request.method
      if (url.pathname === '/api/ideas') {
        if (method === 'GET') {
          return json(response, 200, { ...listIdeas(store.read(), url.searchParams), serverTime: Date.now() }, corsHeaders)
        }
        if (method === 'POST') return json(response, 201, await createIdea(store, await readJson(request), actor), corsHeaders)
      }
      const ideaMatch = /^\/api\/ideas\/([^/]+)$/.exec(url.pathname)
      if (ideaMatch) {
        const id = pathId(ideaMatch[1])
        if (method === 'GET') {
          const idea = store.read().ideas.find((item) => item.id === id)
          if (!idea) throw new ApiError(404, 'not_found', `idea ${id} does not exist`)
          return json(response, 200, idea, corsHeaders)
        }
        if (method === 'PATCH') return json(response, 200, await updateIdea(store, id, await readJson(request), actor), corsHeaders)
        if (method === 'DELETE') return json(response, 200, await deleteIdea(store, id), corsHeaders)
      }

      if (url.pathname === '/api/projects') {
        if (method === 'GET') return json(response, 200, listProjects(store.read()), corsHeaders)
        if (method === 'POST') return json(response, 201, await createProject(store, await readJson(request)), corsHeaders)
      }
      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(url.pathname)
      if (projectMatch && method === 'PATCH') {
        return json(response, 200, await updateProject(store, pathId(projectMatch[1]), await readJson(request)), corsHeaders)
      }
      if (url.pathname === '/api/tags' && method === 'GET') return json(response, 200, listTags(store.read()), corsHeaders)

      return json(response, 404, { error: 'not_found' }, corsHeaders)
    } catch (error) {
      if (error instanceof ValidationError) {
        return json(response, 400, { error: 'invalid_payload', message: error.message }, corsHeaders)
      }
      if (error?.statusCode) {
        return json(response, error.statusCode, { error: error.message, ...(error.detail ? { message: error.detail } : {}) }, corsHeaders)
      }
      console.error('[glimmer-notes] request failed', error)
      return json(response, 500, { error: 'internal_error' }, corsHeaders)
    }
  })
}

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable ${name}`)
  return value
}

export async function startApiFromEnvironment() {
  const port = Number(process.env.PORT || 8769)
  const host = process.env.HOST || '0.0.0.0'
  const dataFile = process.env.DATA_FILE || './data/store.json'
  const server = await createApiServer({
    dataDir: process.env.DATA_DIR || path.dirname(dataFile),
    sessionSecret: required('AUTH_SESSION_SECRET'),
    sessionTtlSeconds: Number(process.env.SESSION_TTL_SECONDS || 2_592_000)
  })
  server.listen(port, host, () => {
    console.log(`[glimmer-notes] backend listening on ${host}:${port}`)
  })
  return server
}
