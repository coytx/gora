/**
 * «Результаты»: the result card of a chat that finished a task (pictures of the chat's version and of the main
 * site, what changed, what the owner can do) and the project's feed of them. Wire types and the small pure rules
 * shared by the server, the desktop's picture taker and the screens. The server sends codes and numbers, never sentences.
 */

import type { MadeUpItem, PassportQuestionView } from "./passport"

export type ShotSize = "desktop" | "phone"
export const SHOT_SIZES: readonly ShotSize[] = ["desktop", "phone"]
/** Page widths the pictures are taken at (CSS pixels). */
export const SHOT_WIDTH: Record<ShotSize, number> = { desktop: 1280, phone: 390 }
/** A picture is the whole page up to this height. */
export const SHOT_MAX_HEIGHT = 2400
export const SHOT_MIN_HEIGHT = 700

/** A region of a picture, in its own pixels. */
export interface ShotBox {
  x: number
  y: number
  w: number
  h: number
}

export interface ShotRegions {
  /** The outlines on the «Было» picture and on the «Стало» picture. */
  before: ShotBox[]
  after: ShotBox[]
  /** The pixel sizes of the two pictures (the boxes are in them). */
  beforeSize: { w: number; h: number }
  afterSize: { w: number; h: number }
}

export type ResultState = "waiting" | "working" | "rework" | "accepted" | "rejected"

export interface ResultCardView {
  id: string
  chatId: string
  chatName: string
  projectId: string
  createdAt: number
  /** The first sentence of the agent's last message; empty when it said nothing. */
  summary: string
  files: number
  added: number
  removed: number
  state: ResultState
  /** The pictures that exist (both sides): empty when taking them did not work. */
  sizes: ShotSize[]
  regions: Partial<Record<ShotSize, ShotRegions>>
  /** Other cards waiting for a decision that change the same files. */
  overlaps: { cardId: string; chatId: string; chatName: string }[]
  /** Changes whenever the pictures are taken again (cache key of the images). */
  shotsAt: number
  /** The pictures could not be taken (the site did not start, ...). */
  shotsFailed: boolean
  /** The main site moved since «Было» was taken, a new picture is on its way. */
  retaking: boolean
  /** Real-world facts of this version the project does not know (scanned and declared), with the owner's decisions. */
  madeUp: MadeUpItem[]
  /** How many of them still wait for a decision: «Принять» is blocked until it is 0. */
  madeUpPending: number
  /** Tasks whose work is inside this version (the earlier tasks of a chain): «Принять» takes them along. */
  includes?: { chatId: string; chatName: string }[]
  /** This version is inside another chat's version (shown there, not on its own). */
  insideChatId?: string
  /** The work went into the main site through this card (by itself or by hand): «Отменить» takes it back. */
  applied?: { at: number; auto: boolean } | null
  /** «Отменить» took it back (the state reads «rejected» for older apps). */
  undoneAt?: number | null
  /** Adding it to the main site did not work (an overlap, unsaved edits in the main folder): what the card says. */
  applyError?: ApplyErrorView | null
}

export interface ApplyErrorView {
  /** `made-up`: waits for the owner's word on made-up facts; `unfinished`: the task has no completed report. */
  code: "conflict" | "main-dirty" | "failed" | "made-up" | "unfinished"
  /** Files that overlap (conflict). */
  conflicts: string[]
  message?: string
  at: number
  /** The retries of a failed merge ran out. */
  gaveUp?: boolean
  /** The task's agent was asked to settle it. */
  agentAsked: boolean
}

export type { PassportQuestionView }

export interface ResultLiveRow {
  chatId: string
  chatName: string
}

/** What the desktop is asked to take pictures of. */
export interface ResultJob {
  chatId: string
  projectId: string
  /** The chat's state the picture is for: a save for another state is dropped. */
  fingerprint: string
  /** The main site's state, kept with the card to know when «Было» is out of date. */
  mainHead: string | null
  /** An existing card whose pictures are retaken. */
  cardId: string | null
}

export const RESULT_MAX_PNG_BYTES = 6 * 1024 * 1024

/** The first sentence of an agent's last message, plain text, never longer than `max`. */
export function firstSentence(raw: string, max = 200): string {
  const text = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
  const paragraph = text
    .split(/\n\s*\n/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .find((part) => part.length > 0)
  if (!paragraph) return ""
  const match = paragraph.match(/^(.+?[.!?…])(\s|$)/)
  // A paragraph that introduces a list or code («…see the list below:») is a sentence without its end: no hanging colon
  const sentence = (match ? match[1]! : paragraph).trim().replace(/\s*:$/, "")
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence
}

/** Whether two lists of files share one. */
export function sharesFiles(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false
  const set = new Set(a)
  return b.some((file) => set.has(file))
}
