import { fixedFeed, type FeedKind, type FixedFeed } from './fixedFeed'
import { oipController } from '../core/parts/oipCompiler'
import type { ParamValue, PartComponent, PartDefinition } from '../core/parts/partApi'
import { sha256Hex } from '../core/sha256'
import { compileComponents, type ComponentOp } from '../core/parts/componentProgram'
import type { ComponentProgram } from './componentPlan'
import type { PartTags } from './embeddedBehavior'
import { deviceOutput, machineController, machineProgram } from './deviceMachine'
import type { PartTiming } from './partSleep'
import type { Reader } from './compiledReaders'

type Kind = 'blade' | 'gate' | 'transfer' | 'eye' | 'laser' | 'curtain' | 'color'
type Known = FeedKind | 'turntable' | 'flex' | Kind | Reader['kind']
const programs = new Map<string, Known>([
  ['5d5fe4b05fccf8c83aef4fe08fd6fa6d323c24f691ca7032b35995c89b8dae31', 'boxFeedWithModel'],
  ['a0ab95a72f9dc1af61ee121b66f15569b1d551406ace3d8b93501b8f6cc98327', 'boxFeed'],
  ['7b9eb5cfdf2a22f4233df350444bb588def3febc8314a17cb5de2938fb4733c2', 'palletFeed'],
  ['13665fa0ad5ee68d19b8b6b30885035826e793db0b5bd15fd58646cd0887d894', 'turntable'],
  ['3a75ca4c1d1bda2532e2c5a3061fba28d98eec7fcceec2caff4a20618bfa006f', 'turntable'],
  ['f493ca4700c1e4f63d638b6fd6e3302a9df569aff2db459ca8fb829d8a0ca947', 'flex'],
  ['093d9bdd5d5de7c1caf5038846d4f12c2eaae86ee249a172e8a06224096169ac', 'tower'],
  ['fe701012a02c8a65f7f52f2fd5df1aba40fbe1b16181200fe9fc527e4f62e31c', 'scanner'],
  ['a9fa81ce1ad5ff8fff95164fa1261f5781b35c21612e042052a344b3feb07ac0', 'blade'],
  ['ed849d150a19dd445f6aa46901f5f28680d427f0b703d6e0358673a1a6e21777', 'blade'],
  ['d5a65f59d9fbc724d9a84bb027e72f9bbf3e9ce80a9f27d6001d0382dd687000', 'gate'],
  ['ded769550b6ee6db61a194c7cce4a866bd0749f3f70d97f5f4370cc49049005d', 'transfer'],
  ['a7b034631377ad0b94c5e9a29c6c6407779f09526510a238fb6f32956263132f', 'eye'],
  ['168d1c0acd39b2aa31f7a0e7bc2becc601e56c55b8bb4c90aeb7e80db7788412', 'laser'],
  ['35093eaecbde4f5b42fc7216844d91e9dda26f2e6fae11780500ffc622ad8d9d', 'curtain'],
  ['68b0c015a229279afa495c0090265dbf3a997aea00ed889395b8a42ff4ae1ea3', 'color'],
])
const known = new Map<string, Known>()
// Match only exact versions embedded in older projects. Validate their bindings
// through the same compiler as authored components.
const legacy: Record<Kind, PartComponent> = {
  blade: { kind: 'jointActuator', joint: 'raise', tagParam: 'tag', activeParam: 'active', travelSeconds: 0.15,
    stroke: { endParam: 'raiseHeight', startParam: 'airPressureHeight', startOffset: -0.12 } },
  eye: { kind: 'presence', beam: 'lens', rangeParam: 'maxRange', tagParam: 'tag', lamp: 'led',
    normallyClosedParam: 'normallyClosed', markParam: 'mark' },
  laser: { kind: 'distance', beam: 'lens', rangeParam: 'maxRange', tagParam: 'distanceTag', lamp: 'led' },
  gate: { kind: 'gate', joint: 'swing', tagParam: 'tag', activeParam: 'open',
      angleParam: 'openAngle', speedParam: 'openSpeed', normallyClosedParam: 'normallyClosed' },
  transfer: { kind: 'transfer', joint: 'lift', tagParam: 'popupTag', activeParam: 'raised', stroke: 0.095,
      timeParam: 'raiseTime', speedParam: 'speed', setpointTagParam: 'speedTag',
      fpm: { enabledParam: 'fpmUnits', speedParam: 'speedFpm', setpointTagParam: 'speedFpmTag' } },
  color: { kind: 'color', beam: 'lens', rangeParam: 'maxRange', tagParam: 'colorTag',
      colorsParam: 'colors', toleranceParam: 'tolerance', lamp: 'led' },
  curtain: { kind: 'curtain', beam: 'beams', rangeParam: 'width', tagParam: 'tag',
      mutingTagParam: 'mutingLampTag', clearLamp: 'ossd', stopLamp: 'stop', mutingLamp: 'muting' },
}

function program(source: string) {
  const hit = known.get(source)
  if (hit) return hit
  if (!source.includes('ctx.spawn(') && !source.includes('ctx.sense(') && !source.includes('ctx.moveJoint(') && !source.includes('ctx.joints.raise') && !source.includes('LAMP_TEST_S') && !source.includes('ctx.grips.deck')) return
  const kind = programs.get(sha256Hex(source.replace(/\r\n/g, '\n')))
  if (kind && known.size < programs.size * 2) known.set(source, kind)
  return kind
}

export type DeviceSpec = ComponentProgram

export function compileDevice(source: string, def: PartDefinition, p: Record<string, ParamValue>, key: (name: string) => string,
  real: ReadonlyMap<string, unknown>, inputs: PartTags, ops: ComponentOp[] | undefined, timing: PartTiming): DeviceSpec | undefined {
  let feed: FixedFeed | undefined
  if (!ops) {
    const controller = oipController(def)?.kind
    const kind = controller === 'boxFeed' ? 'boxFeedWithModel'
      : controller === 'palletFeed' || machineController(controller) ? controller : program(source)
    if (!kind) return
    if (kind === 'boxFeed' || kind === 'boxFeedWithModel' || kind === 'palletFeed') {
      if (typeof p.product !== 'string') return
      feed = fixedFeed(kind, p, key, p.product)
      if (!feed || real.has(feed.run)) return
      ops = []
    } else if (machineController(kind) || kind === 'tower') {
      const result = machineProgram(kind, p, key, inputs, timing)
      if (!result) return
      const { drive, reader } = result
      if (drive?.kind === 'turntable' && (real.has(drive.done) || real.has(drive.enable))) return
      if (drive?.kind === 'flex' && (real.has(drive.full) || real.has(key(String(p.runTag))) || real.has(key(String(p.releaseTag))))) return
      if (reader?.kind === 'scanner' && (real.has(reader.read) || real.has(reader.miss))) return
      return result
    } else {
      try {
        ops = compileComponents({ params: def.params, joints: def.joints, lamps: def.lamps, components: [legacy[kind]] }, p, key)
      } catch { return } // Keep unusual legacy parameters on the original script.
    }
  }
  if (!ops || ops.some(op => {
    // The indexed plan covers a plain position drive and one drive for the part. The reference runner takes the rest.
    if (op.kind === 'surfaceDrive' && op.deck) return true
    if (op.kind === 'spawner' && (op.base || op.batch || op.runFrom || op.runSlot !== undefined)) return true
    if (op.kind === 'textMatch' || op.kind === 'textSource' || op.kind === 'rowPose' || op.kind === 'vehicle') return true
    if (op.kind === 'servoDrive' || op.kind === 'magazine' || (op.kind !== 'despawner' && 'zone' in op)) return true
    if (op.kind === 'logic' || op.kind === 'lampBank' || op.kind === 'loadCell' || op.kind === 'contact' || 'enable' in op) return false
    if (op.kind === 'surfaceDrive') return real.has(op.run) || real.has(op.running)
    if (op.kind === 'positionDrive') return real.has(op.inPositionTag) || op.command || op.scale !== undefined ||
      op.targetSlot !== undefined || !!(op.speedTag ?? op.atMinTag ?? op.atMaxTag)
    if (op.kind === 'gripper' && op.holdingTag && real.has(op.holdingTag)) return true
    if (op.kind === 'curtain' && real.has(op.muting)) return true
    return op.kind !== 'distance' && op.kind !== 'color' && real.has(op.tag)
  })) return
  return { ops, inputs, out: deviceOutput(), feed }
}
