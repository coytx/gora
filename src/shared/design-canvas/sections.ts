/**
 * Sections of the canvas: a named frame around the boards that belong together, usually one screen in its sizes («Главная» for the computer
 * and for the phone). A section is a word in the header of its boards (`section`), nothing of its own is stored: its frame is the box
 * of its boards, so it can never lose them, and a section without boards does not exist.
 *
 * Pure: the editor, the agents' tool and the server share it. All numbers are canvas units.
 */
export interface SectionBoard { id: string; name: string; x: number; y: number; w: number; /** 0 or less: not known (its content decides and nobody drew it yet). */ h: number; section?: string; screen?: string }
export interface Placement { id: string; x: number; y: number; section?: string | null }
export interface SectionBox { x: number; y: number; w: number; h: number }

export const SECTION_PAD = 96
/** Room over the boards of a section for their names, which keep their size on screen while the canvas is zoomed out. */
export const SECTION_TOP = 176
export const SECTION_BOARD_GAP = 96
export const SECTION_GAP = 280
/** What a board whose height nobody knows is taken for. */
const HEIGHT_GUESS = 3600
/** A row of sections an agent adds to goes on in a new row after this width. */
const ROW_WIDTH = 16_000
const PAGE_ASPECT = 1.6

// i18n-ignore: words of screen names, not interface text
const DEVICE = /^(?:компьютер|десктоп|ноутбук|пк|телефон|мобильн[а-яё]*|мобайл|планшет|desktop|computer|laptop|pc|web|phone|mobile|tablet)(?:\s.*)?$/i
/** The name of a screen without its size and its version: «Каталог · фильтры · телефон (v2)» is «Каталог · фильтры». */
export function sectionNameOf(name: string): string {
  const parts = name.replace(/\s*\([^()]*\)\s*$/, "").split(/\s+[·|/—–-]\s+/).map((p) => p.trim()).filter(Boolean)
  while (parts.length > 1 && DEVICE.test(parts[parts.length - 1]!)) parts.pop()
  return (parts.join(" · ") || name.trim()).slice(0, 120)
}

const heightOf = (b: SectionBoard): number => (b.h > 0 ? b.h : HEIGHT_GUESS)
const byPlace = (a: { x: number; y: number }, b: { x: number; y: number }): number => a.y - b.y || a.x - b.x

/** The section every board would stand in: its own, else the one its screen already has, else a new one by the name of the screen. */
export function sectionsFor(boards: readonly SectionBoard[]): Map<string, string> {
  const ofScreen = new Map<string, string>()
  const taken = new Map<string, string>()
  for (const b of boards) if (b.section) { taken.set(b.section, `s:${b.section}`); if (b.screen && !ofScreen.has(b.screen)) ofScreen.set(b.screen, b.section) }
  const byKey = new Map<string, string>()
  const out = new Map<string, string>()
  // the widest board of a screen names it: «Главная · компьютер» rather than a phone board that somebody called «м»
  for (const b of [...boards].sort((p, q) => q.w - p.w)) {
    const known = b.section ?? (b.screen ? ofScreen.get(b.screen) : undefined)
    if (known) { out.set(b.id, known); continue }
    const word = sectionNameOf(b.name)
    const key = b.screen ? `k:${b.screen}` : `n:${word.toLowerCase()}`
    let name = byKey.get(key)
    if (name === undefined) {
      // another screen of the same name is another section
      name = word
      for (let i = 2; taken.has(name) && taken.get(name) !== key; i++) name = `${word} ${i}`
      taken.set(name, key)
      byKey.set(key, name)
    }
    out.set(b.id, name)
  }
  return out
}

const boxOf = (boards: readonly SectionBoard[]): SectionBox => {
  const x = Math.min(...boards.map((b) => b.x)), y = Math.min(...boards.map((b) => b.y))
  const r = Math.max(...boards.map((b) => b.x + b.w)), d = Math.max(...boards.map((b) => b.y + heightOf(b)))
  return { x: x - SECTION_PAD, y: y - SECTION_TOP, w: r - x + SECTION_PAD * 2, h: d - y + SECTION_TOP + SECTION_PAD }
}

/** The frames of the sections, by name, in reading order (rows top to bottom, each left to right). */
export function sectionFrames(boards: readonly SectionBoard[]): Map<string, SectionBox> {
  const groups = new Map<string, SectionBoard[]>()
  for (const b of boards) if (b.section) { const l = groups.get(b.section); if (l) l.push(b); else groups.set(b.section, [b]) }
  return new Map([...groups].map(([name, l]) => [name, boxOf(l)] as const).sort((a, b) => byPlace(a[1], b[1])))
}

/**
 * Every board of a page in its section: the sizes of one screen side by side, the wide one first; the sections on shelves in the order
 * they stood in. Only what changes comes back.
 */
export function arrangeSections(boards: readonly SectionBoard[]): Placement[] {
  if (boards.length === 0) return []
  const names = sectionsFor(boards)
  const groups = new Map<string, SectionBoard[]>()
  for (const b of [...boards].sort(byPlace)) { const n = names.get(b.id)!; const l = groups.get(n); if (l) l.push(b); else groups.set(n, [b]) }
  const cells = [...groups].map(([name, l]) => {
    const row = [...l].sort((a, b) => b.w - a.w || a.x - b.x)
    return { name, row, w: row.reduce((s, b) => s + b.w, 0) + SECTION_BOARD_GAP * (row.length - 1) + SECTION_PAD * 2, h: Math.max(...row.map(heightOf)) + SECTION_TOP + SECTION_PAD }
  })
  const area = cells.reduce((s, c) => s + (c.w + SECTION_GAP) * (c.h + SECTION_GAP), 0)
  const width = Math.max(Math.sqrt(area * PAGE_ASPECT), ...cells.map((c) => c.w))
  const out: Placement[] = []
  let x = 0, y = 0, shelf = 0
  for (const c of cells) {
    if (x > 0 && x + c.w > width) { x = 0; y += shelf + SECTION_GAP; shelf = 0 }
    let bx = x + SECTION_PAD
    for (const b of c.row) {
      const at = { x: Math.round(bx), y: Math.round(y + SECTION_TOP) }
      if (b.x !== at.x || b.y !== at.y || b.section !== c.name) out.push({ id: b.id, ...at, section: c.name })
      bx += b.w + SECTION_BOARD_GAP
    }
    x += c.w + SECTION_GAP
    shelf = Math.max(shelf, c.h)
  }
  return out
}

/** The section a board dropped at its place belongs to: the frame its middle is in; its own as long as it still touches it; else none. */
export function sectionAt(boards: readonly SectionBoard[], moved: SectionBoard): string | null {
  const frames = sectionFrames(boards.filter((b) => b.id !== moved.id))
  // a tall board is taken by where its top stands: that is what the hand holds
  const cx = moved.x + moved.w / 2, cy = moved.y + Math.min(heightOf(moved) / 2, 600)
  for (const [name, f] of frames) if (cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h) return name
  if (!moved.section) return null
  if (!frames.has(moved.section)) return moved.section
  // its own frame as it was when the board was picked up: a nudge must not throw the last board of the row out
  const own = sectionFrames(boards).get(moved.section)!
  const near = moved.x < own.x + own.w && moved.x + moved.w > own.x && moved.y < own.y + own.h && moved.y + heightOf(moved) > own.y
  return near ? moved.section : null
}

/** Moves everything of the row to the right of `from` so that a frame reaching to `right` has room again. */
function makeRoom(boards: readonly SectionBoard[], own: string, frame: SectionBox): Placement[] {
  const frames = sectionFrames(boards)
  const row = [...frames].filter(([name, f]) => name !== own && Math.abs(f.y - frame.y) < 1 && f.x > frame.x)
  if (!row.length) return []
  const push = frame.x + frame.w + SECTION_GAP - Math.min(...row.map(([, f]) => f.x))
  if (push <= 0) return []
  const names = new Set(row.map(([name]) => name))
  return boards.filter((b) => b.section && names.has(b.section)).map((b) => ({ id: b.id, x: b.x + push, y: b.y }))
}

/** A board put into a section by its name: beside the ones that are there (their neighbours make room), or where it stands when it is the first. */
export function placeInSection(boards: readonly SectionBoard[], id: string, section: string): Placement[] {
  const b = boards.find((x) => x.id === id)
  if (!b) return []
  const members = boards.filter((x) => x.section === section && x.id !== id)
  if (!members.length) return [{ id, x: b.x, y: b.y, section }]
  const at = { x: Math.round(Math.max(...members.map((m) => m.x + m.w)) + SECTION_BOARD_GAP), y: Math.min(...members.map((m) => m.y)) }
  const others = boards.filter((x) => x.id !== id)
  return [{ id, ...at, section }, ...makeRoom(others, section, boxOf([...members, { ...b, ...at }]))]
}

/** The boards of one section side by side again, the wide one first, from where its frame stands; the row makes room. */
export function tidySection(boards: readonly SectionBoard[], section: string): Placement[] {
  const members = boards.filter((b) => b.section === section)
  if (!members.length) return []
  const frame = boxOf(members)
  let x = frame.x + SECTION_PAD
  const y = Math.round(frame.y + SECTION_TOP)
  const placed = [...members].sort((a, b) => b.w - a.w || a.x - b.x).map((b) => { const at = { ...b, x: Math.round(x), y }; x += b.w + SECTION_BOARD_GAP; return at })
  const own = placed.filter((b) => { const was = members.find((m) => m.id === b.id)!; return was.x !== b.x || was.y !== b.y })
  return [...own.map((b) => ({ id: b.id, x: b.x, y: b.y })), ...makeRoom(boards, section, boxOf(placed))]
}

/**
 * Where a board drawn by an agent stands. On a page kept in sections it joins the section of its screen (the boards in the way make room) or
 * opens a new one at the end; the first board of a page starts it that way. A page without sections goes on as one row.
 */
export function placeNewBoard(page: readonly SectionBoard[], board: SectionBoard): { x: number; y: number; section?: string; moves: Placement[] } {
  if (page.length && !page.some((b) => b.section)) return { x: Math.max(0, ...page.map((b) => b.x + b.w + 80)), y: 0, moves: [] }
  const section = board.section ?? sectionsFor([...page, board]).get(board.id)!
  if (page.some((b) => b.section === section)) {
    const [own, ...moves] = placeInSection([...page, { ...board, section: undefined }], board.id, section)
    return { x: own!.x, y: own!.y, section, moves }
  }
  const frames = [...sectionFrames(page).values()]
  if (!frames.length) return { x: SECTION_PAD, y: SECTION_TOP, section, moves: [] }
  const left = Math.min(...frames.map((f) => f.x))
  const last = Math.max(...frames.map((f) => f.y))
  const row = frames.filter((f) => f.y === last)
  const right = Math.max(...row.map((f) => f.x + f.w))
  if (right + SECTION_GAP + board.w + SECTION_PAD * 2 - left <= ROW_WIDTH) return { x: right + SECTION_GAP + SECTION_PAD, y: last + SECTION_TOP, section, moves: [] }
  return { x: left + SECTION_PAD, y: Math.max(...frames.map((f) => f.y + f.h)) + SECTION_GAP + SECTION_TOP, section, moves: [] }
}
