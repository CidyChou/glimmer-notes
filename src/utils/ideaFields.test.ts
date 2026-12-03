import assert from 'node:assert/strict'
import test from 'node:test'
import { NEW_IDEA_FIELDS, normalizeIdeaFields } from './ideaFields'

test('old records without todo fields get defaults', () => {
  assert.deepEqual(normalizeIdeaFields({}), {
    kind: 'idea',
    status: 'todo',
    dueAt: null,
    completedAt: null,
    createdBy: 'user',
    updatedBy: 'user'
  })
  assert.deepEqual(normalizeIdeaFields({}), { ...NEW_IDEA_FIELDS })
})

test('valid agent-written fields are preserved', () => {
  const fields = normalizeIdeaFields({
    kind: 'todo',
    status: 'doing',
    dueAt: 1_800_000_000_000,
    completedAt: null,
    createdBy: 'agent',
    updatedBy: 'agent'
  })
  assert.equal(fields.kind, 'todo')
  assert.equal(fields.status, 'doing')
  assert.equal(fields.dueAt, 1_800_000_000_000)
  assert.equal(fields.createdBy, 'agent')
  assert.equal(fields.updatedBy, 'agent')
})

test('invalid values fall back instead of poisoning local storage', () => {
  const fields = normalizeIdeaFields({ kind: 'epic', status: 'blocked', dueAt: 'soon', completedAt: -1, createdBy: 'robot' })
  assert.equal(fields.kind, 'idea')
  assert.equal(fields.status, 'todo')
  assert.equal(fields.dueAt, null)
  assert.equal(fields.completedAt, null)
  assert.equal(fields.createdBy, 'user')
})

test('updatedBy defaults to createdBy', () => {
  assert.equal(normalizeIdeaFields({ createdBy: 'agent' }).updatedBy, 'agent')
})
