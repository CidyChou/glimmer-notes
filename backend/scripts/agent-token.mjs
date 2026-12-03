#!/usr/bin/env node
// Manage per-space agent API tokens (stored hashed in $DATA_DIR/agent-tokens.json).
//
//   GLIMMER_SPACE_KEY=... DATA_DIR=/var/lib/glimmer-notes node backend/scripts/agent-token.mjs create [--label pike]
//   DATA_DIR=... node backend/scripts/agent-token.mjs list
//   DATA_DIR=... node backend/scripts/agent-token.mjs revoke <token-id>
//
// The space key is read from the GLIMMER_SPACE_KEY environment variable (never from argv, so it does not
// end up in shell history). The plaintext token is printed once on create and cannot be recovered later.
import path from 'node:path'
import { createAgentToken, listAgentTokens, revokeAgentToken } from '../lib/agentTokens.mjs'
import { isValidSpaceKey, normalizeSpaceKey, spaceIdForKey } from '../lib/spaces.mjs'

const dataDir = process.env.DATA_DIR || path.dirname(process.env.DATA_FILE || './data/store.json')
const [command, ...rest] = process.argv.slice(2)

function usage() {
  console.error('Usage: agent-token.mjs create [--label name] | list | revoke <token-id>')
  process.exit(2)
}

if (command === 'create') {
  const labelIndex = rest.indexOf('--label')
  const label = labelIndex >= 0 ? rest[labelIndex + 1] : 'agent'
  const key = normalizeSpaceKey(process.env.GLIMMER_SPACE_KEY)
  if (!isValidSpaceKey(key)) {
    console.error('Set GLIMMER_SPACE_KEY to the space key (1-64 characters).')
    process.exit(2)
  }
  const { token, id } = await createAgentToken(dataDir, spaceIdForKey(key), label)
  console.error(`Created token ${id} (label: ${label}). Store it now, it will not be shown again:`)
  console.log(token)
} else if (command === 'list') {
  const tokens = await listAgentTokens(dataDir)
  for (const t of tokens) {
    console.log(`${t.id}\t${t.label}\tspace ${t.spaceId.slice(0, 8)}…\tcreated ${new Date(t.createdAt).toISOString()}\t${t.revokedAt ? 'revoked' : 'active'}`)
  }
} else if (command === 'revoke' && rest[0]) {
  const ok = await revokeAgentToken(dataDir, rest[0])
  if (!ok) {
    console.error(`No token with id ${rest[0]}`)
    process.exit(1)
  }
  console.error(`Revoked ${rest[0]}`)
} else {
  usage()
}
