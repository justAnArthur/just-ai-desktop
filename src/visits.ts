/** The sessions shown, oldest first, and which one is current: ⌘[ goes back through them, ⌘] forward again. */
export interface Visits {
  ids: string[]
  at: number
}

/** How many visits back ⌘[ reaches. */
const KEPT = 50

export const noVisits: Visits = { ids: [], at: -1 }

/** Showing `id`: a new visit drops the ones ahead of the current, as a browser's history does. */
export function visit(visits: Visits, id: string): Visits {
  if (visits.ids[visits.at] === id) return visits
  const ids = [...visits.ids.slice(0, visits.at + 1), id].slice(-KEPT)
  return { ids, at: ids.length - 1 }
}

/** The visit `step` away from the current (−1 back, 1 forward) that is still there, skipping ones `exists` rules out. */
export function step(visits: Visits, by: -1 | 1, exists: (id: string) => boolean): Visits | undefined {
  for (let at = visits.at + by; at >= 0 && at < visits.ids.length; at += by) {
    if (exists(visits.ids[at])) return { ...visits, at }
  }
}
