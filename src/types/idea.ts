import type { IdeaColorSlot } from '@/theme/themes'

export type PriorityKey = 'inbox' | 'urgent' | 'important' | 'quick'

export type IdeaKind = 'idea' | 'todo'

export type TodoStatus = 'todo' | 'doing' | 'done'

/** Who last wrote a record: the app user, or the assistant through the REST API / CLI. */
export type IdeaActor = 'user' | 'agent'

export type IdeaDropTarget = PriorityKey | 'archive'

export const LEGACY_PROJECT_TAG_ID = 'tag-project'
export const DEFAULT_PROJECT_ID = 'project-default'
export const DEFAULT_PROJECT_COLOR_SLOT: IdeaColorSlot = 1

export interface IdeaProject {
  id: string
  name: string
  colorSlot: IdeaColorSlot
  createdAt: number
  updatedAt: number
  isDefault: boolean
}

export interface IdeaTag {
  id: string
  name: string
  colorSlot: IdeaColorSlot
  createdAt: number
  updatedAt: number
}

export interface Idea {
  id: string
  text: string
  createdAt: number
  updatedAt: number
  colorSlot: IdeaColorSlot
  projectId: string
  tagIds: string[]
  pinned: boolean
  priority: PriorityKey
  archivedAt: number | null
  /** 'idea' (default) or 'todo'. `status`, `dueAt` and `completedAt` are meaningful for todos. */
  kind: IdeaKind
  status: TodoStatus
  dueAt: number | null
  completedAt: number | null
  createdBy: IdeaActor
  updatedBy: IdeaActor
}

export interface IdeaTombstone {
  id: string
  deletedAt: number
}
