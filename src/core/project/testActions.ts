import { isControllerName } from '../io/controllerTag'
import { isCameraResult, type CameraResult } from '../vision/cameraResult'
import { MACHINE_PLC_ACTIONS, PROJECT_PLC, type MachinePlcCommand } from '../machinePlc'

// Unlike a test input overlay, these actions happen once between scans. The array order breaks ties.
type Values = Record<string, boolean | number | string>
type Position = [number, number, number]
export type TestAction = { at: number } & (
  | MachinePlcCommand
  | { type: 'writePlcVars'; values: Values }
  | { type: 'forceTag'; name: string; value: Values[string] }
  | { type: 'setForces'; forces: Values }
  | { type: 'freezeBody'; partId: string; frozen: boolean }
  | { type: 'moveBody'; partId: string; position: Position; rotation: [number, number, number, number] | null }
  | { type: 'holdBody'; partId: string; held: boolean }
  | { type: 'setHoldTarget'; partId: string; position: Position; rotationY: number }
  | { type: 'setPilotBody'; position: Position | null }
  | ({ type: 'cameraResult'; partId: string } & CameraResult)
)

const name = (v: unknown) => typeof v === 'string' && v.trim() !== ''
const value = (v: unknown) => typeof v === 'boolean' || typeof v === 'string' || Number.isFinite(v)
const vector = (v: unknown, n: number) => Array.isArray(v) && v.length === n && v.every(Number.isFinite)
const table = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v)
  && Object.entries(v).every(([key, val]) => name(key) && value(val))

function valid(row: unknown, duration: number): row is TestAction {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false
  const a = row as Record<string, unknown>
  if (typeof a.at !== 'number' || !(a.at >= 0 && a.at < duration)) return false
  const keys = (...fields: string[]) => Object.keys(a).every(k => k === 'at' || k === 'type' || fields.includes(k))
  switch (a.type) {
    case 'controlMachinePlc': return keys('name', 'action') && typeof a.name === 'string' && (a.name === PROJECT_PLC || isControllerName(a.name))
      && MACHINE_PLC_ACTIONS.some(v => v === a.action)
    case 'writePlcVars': return keys('values') && table(a.values)
    case 'forceTag': return keys('name', 'value') && name(a.name) && value(a.value)
    case 'setForces': return keys('forces') && table(a.forces)
    case 'setPilotBody': return keys('position') && (a.position === null || vector(a.position, 3))
    case 'freezeBody': return keys('partId', 'frozen') && name(a.partId) && typeof a.frozen === 'boolean'
    case 'holdBody': return keys('partId', 'held') && name(a.partId) && typeof a.held === 'boolean'
    case 'setHoldTarget': return keys('partId', 'position', 'rotationY') && name(a.partId) && vector(a.position, 3) && Number.isFinite(a.rotationY)
    case 'moveBody': return keys('partId', 'position', 'rotation') && name(a.partId) && vector(a.position, 3)
      && (a.rotation === null || (vector(a.rotation, 4) && Math.abs(Math.hypot(...a.rotation as number[]) - 1) < 0.001))
    case 'cameraResult': {
      const { at: _at, type: _type, partId, ...result } = a
      return name(partId) && isCameraResult(result)
    }
    default: return false
  }
}

export function testActions(raw: unknown, duration: number, errors: string[]): TestAction[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    errors.push('actions must be an array')
    return []
  }
  return raw.filter((a, i): a is TestAction => {
    if (valid(a, duration)) return true
    errors.push(`actions[${i}] needs a supported action, its exact fields and a time before the end of the test`)
    return false
  })
}
