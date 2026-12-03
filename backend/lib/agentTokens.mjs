import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isSpaceId } from './spaces.mjs'

export const AGENT_TOKEN_PREFIX = 'gna_'
export const AGENT_TOKEN_FILE = 'agent-tokens.json'

export function hashAgentToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function looksLikeAgentToken(token) {
  return typeof token === 'string' && token.startsWith(AGENT_TOKEN_PREFIX)
}

/**
 * Per-space API tokens for non-interactive clients (the assistant CLI). Only a SHA-256 hash is stored,
 * so the plaintext token exists once, at creation time. The file is re-read when it changes on disk,
 * which lets `agent-token.mjs` create/revoke tokens without restarting the server.
 */
export class AgentTokenRegistry {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, AGENT_TOKEN_FILE)
    this.cache = { stamp: '', byHash: new Map() }
  }

  async #load() {
    let info
    try {
      info = await stat(this.filePath)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.cache = { stamp: '', byHash: new Map() }
      return this.cache.byHash
    }
    const stamp = `${info.mtimeMs}:${info.size}`
    if (stamp === this.cache.stamp) return this.cache.byHash
    const parsed = JSON.parse(await readFile(this.filePath, 'utf8'))
    const byHash = new Map()
    for (const entry of Array.isArray(parsed.tokens) ? parsed.tokens : []) {
      if (typeof entry?.hash === 'string' && isSpaceId(entry.spaceId)) byHash.set(entry.hash, entry)
    }
    this.cache = { stamp, byHash }
    return byHash
  }

  /** Returns `{ spaceId, tokenId, actor: 'agent' }` or null. */
  async verify(token) {
    if (!looksLikeAgentToken(token) || token.length > 200) return null
    const entry = (await this.#load()).get(hashAgentToken(token))
    if (!entry || entry.revokedAt) return null
    return { spaceId: entry.spaceId, tokenId: entry.id, actor: 'agent' }
  }
}

async function readFileEntries(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'))
    return Array.isArray(parsed.tokens) ? parsed.tokens : []
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

async function writeEntries(filePath, tokens) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tempFile = `${filePath}.tmp-${process.pid}`
  await writeFile(tempFile, JSON.stringify({ version: 1, tokens }, null, 2) + '\n', { mode: 0o600 })
  await rename(tempFile, filePath)
  await chmod(filePath, 0o600)
}

export async function createAgentToken(dataDir, spaceId, label = 'agent', now = Date.now()) {
  if (!isSpaceId(spaceId)) throw new Error('invalid space id')
  const filePath = path.join(dataDir, AGENT_TOKEN_FILE)
  const tokens = await readFileEntries(filePath)
  const token = AGENT_TOKEN_PREFIX + randomBytes(32).toString('base64url')
  const entry = {
    id: `tok_${randomBytes(6).toString('hex')}`,
    spaceId,
    label: String(label).slice(0, 64),
    hash: hashAgentToken(token),
    createdAt: now,
    revokedAt: null
  }
  await writeEntries(filePath, [...tokens, entry])
  return { token, id: entry.id }
}

export async function listAgentTokens(dataDir) {
  const tokens = await readFileEntries(path.join(dataDir, AGENT_TOKEN_FILE))
  return tokens.map(({ hash: _hash, ...rest }) => rest)
}

export async function revokeAgentToken(dataDir, id, now = Date.now()) {
  const filePath = path.join(dataDir, AGENT_TOKEN_FILE)
  const tokens = await readFileEntries(filePath)
  const entry = tokens.find((item) => item.id === id)
  if (!entry) return false
  if (!entry.revokedAt) entry.revokedAt = now
  await writeEntries(filePath, tokens)
  return true
}
