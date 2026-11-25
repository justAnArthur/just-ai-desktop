import { expect, test } from 'bun:test'
import { noVisits, step, visit } from './visits'

test('back and forward through the sessions shown, as a browser goes', () => {
  const all = ['a', 'b', 'c'].reduce(visit, noVisits)
  expect(all).toEqual({ ids: ['a', 'b', 'c'], at: 2 })
  expect(visit(all, 'c')).toBe(all)
  const back = step(all, -1, () => true)!
  expect(back.ids[back.at]).toBe('b')
  expect(step(back, 1, () => true)?.at).toBe(2)
  // A new visit from the middle drops the ones ahead.
  expect(visit(back, 'd')).toEqual({ ids: ['a', 'b', 'd'], at: 2 })
  expect(step(noVisits, -1, () => true)).toBeUndefined()
  expect(step(all, 1, () => true)).toBeUndefined()
})

test('a session gone since is skipped', () => {
  const all = ['a', 'b', 'c'].reduce(visit, noVisits)
  expect(step(all, -1, id => id !== 'b')?.at).toBe(0)
  expect(step(all, -1, id => id === 'c')).toBeUndefined()
})
