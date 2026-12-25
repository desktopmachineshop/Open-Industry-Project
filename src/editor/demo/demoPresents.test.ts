import { expect, it } from 'vitest'
import { demoPresents } from './demoPresents'

it('wraps only the demo, through January 1, 2027', () => {
  const last = new Date(2027, 0, 1, 23, 59, 59)
  expect(demoPresents(true, last)).toBe(true)
  expect(demoPresents(false, last)).toBe(false)
  expect(demoPresents(true, new Date(2027, 0, 2))).toBe(false)
  expect(demoPresents(true, new Date(2027, 11, 25))).toBe(false)
})
