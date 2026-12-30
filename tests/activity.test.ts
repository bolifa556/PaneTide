import { expect, it } from 'vitest'
import { footerPhase } from '../src/activity'

it('prioritizes action requests and progress above the native shortcuts footer', () => {
  expect(footerPhase('Would you like to run this command?\nYes, proceed\n? for shortcuts')).toBe(
    'waiting',
  )
  expect(footerPhase('• Working (5s • esc to interrupt)\n› Ask Codex to do anything')).toBe('working')
  expect(footerPhase('› Ask Codex to do anything\n← for agents')).toBe('idle')
  expect(footerPhase('')).toBeUndefined()
  expect(footerPhase('OpenAI Codex v0.180.0')).toBeUndefined()
})
