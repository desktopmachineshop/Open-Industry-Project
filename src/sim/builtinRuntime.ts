import { signalInstance } from '../core/signalModule'
import { oipController, passiveOipPart } from '../core/parts/oipCompiler'
import { sha256Hex } from '../core/sha256'
import type { PartContext, PartDefinition } from '../core/parts/partApi'
import { agv } from './builtinAgv'
import { dispenser } from './builtinDispenser'
import { wrapper } from './builtinWrapper'
import { gantry } from './builtinGantry'
import { feed } from './builtinFeed'

type Tick = (ctx: PartContext) => void
type Kind = 'passive' | 'agv' | 'dispenser' | 'wrapper' | 'gantry' | 'button' | 'robot' | 'camera' | 'boxFeed' | 'palletFeed'
// Tick closures may cache configuration. All mutable controller state must
// be in the record copied by captureBuiltin, or in the robot's own job.
export type Builtin =
  | { kind: 'passive'; tick?: never; state?: never }
  | { kind: 'robot'; tick: Tick; state?: never }
  | { kind: Exclude<Kind, 'passive' | 'robot'>; tick: Tick; state: Float64Array }

// Projects own their source. A fork with the same package ID, or a different
// revision of a stock part, must still execute the behavior it was saved with.
const programs = new Map<string, Kind>([
  ['89f05c9a3a495c3c998bd90d88270980ae3ac4bb343a9c8c8c84e95f5f27a1d6', 'agv'],
  ['1a9485d76a6d48029c0adc4b1c13e9de890986c42d4cea98444420fe19f894ff', 'dispenser'],
  ['04a6ff3911995960a54660301eb3845d3d93ec0c496f887f6a8d6c55340c04bb', 'wrapper'],
  ['2bdc9da39a48eb8356a05d04eb31ac15158c7b328f54164286dee4ed95a81733', 'button'],
  ['12c17b5eb1d8add77ad44ba5cca215e2ead72507986b5fab473e66790a5e9b45', 'gantry'],
  ['dd4b790413b6743624c07fbfc43acb5881d7864f7868cd28e6e49fb13d677552', 'robot'],
  ['4b1dca20aac6c6f434610fb02a2dc6b28f367d5c499298cc1ef363560617ce87', 'camera'],
  ['5d5fe4b05fccf8c83aef4fe08fd6fa6d323c24f691ca7032b35995c89b8dae31', 'boxFeed'],
  ['7b9eb5cfdf2a22f4233df350444bb588def3febc8314a17cb5de2938fb4733c2', 'palletFeed'],
  ['10011d4ffa557ed57eeedf2a304977d455f64ab82e922ddcb35190b78de556a6', 'passive'], // bollards
  ['3a4cdf87a76f8745b2624dd955c7ee5e762c1630a2be49f5b6a0822e0b0a7ebf', 'passive'], // box
  ['ee43bff4536395bc85b5aeb96da6a4db511d21e78aaed009ba34ea0f8a728389', 'passive'], // fence
  ['8320bc72b11334260a2597e0fba9d42cb40c098cebd485bfd58d935611fc5a10', 'passive'], // floor-marking
  ['d0df70c059f71f1a2b74c80d5c92b6bcc4128415b813b43fbaa2435ef3b83218', 'passive'], // guardRail
  ['20e8073c9d27365aab27b53e4eddbec415924fa0eec300799f1590d2a655504d', 'passive'], // pallet
  ['d1a87643261157f15bcd731c963e54ed04cd805506bf337922aa2d52592c9bf1', 'passive'], // platform
  ['7055989820ced98af588771d844863a8426dc4456cd90cb06d7b380e5deec5c9', 'passive'], // rack
  ['20128be1435a19b4f36ea420e5f16c0def488a0e115ed3a38994bfb00266bf2a', 'passive'], // shape
  ['9ca2f1413f5cd7cf479f34f9eab00b84c354ec0a7f0ac9c5a583164a6156396b', 'passive'], // stairs
  ['71d2b186030b25de99f431ef910b158adf71bca91cc8f9ace9a6f5c3419f75f6', 'passive'], // unit-load
])
const known = new Map<string, Kind>()
function recognize(source: string) {
  if (source === 'definePart({ step() {} })' || source === 'definePart({ react() {} })') return 'passive'
  const hit = known.get(source)
  if (hit) return hit
  const kind = programs.get(sha256Hex(source.replace(/\r\n/g, '\n')))
  if (kind && known.size < programs.size * 2) known.set(source, kind)
  return kind
}

const CAMERA_FLAGS = ['readTag', 'boxTag']
const CAMERA_TEXTS = ['labelTag', 'boxLabelTag']
const CAMERA_NUMBERS = ['codeTag', 'countTag', 'boxCountTag', 'pictureTag', 'boxXTag', 'boxYTag', 'boxAngleTag', 'boxLengthTag', 'boxWidthTag', 'boxHeightTag', 'ageTag']

interface Kernel {
  memory: { buffer: ArrayBuffer }
  builtin_buffer(length: number): number
  builtin_step(kind: number, length: number): number
}

let wasm: Kernel | undefined
let capacity = 0
let address = 0
export function runner(kind: number) {
  const kernel = wasm ??= signalInstance() as Kernel
  let scratch: Float64Array | undefined
  // No callbacks or allocations inside builtin_step. Reacquire the view
  // after resizing because Wasm memory growth invalidates borrowed views.
  return (data: Float64Array) => {
    if (data.length > capacity) {
      capacity = data.length
      address = kernel.builtin_buffer(capacity)
    }
    if (scratch?.length !== data.length || scratch.byteOffset !== address) {
      scratch = new Float64Array(kernel.memory.buffer, address, data.length)
    }
    scratch.set(data)
    if (!kernel.builtin_step(kind, data.length)) throw Error('Invalid Wasm part record ' + kind)
    data.set(scratch)
  }
}

function button(run: (data: Float64Array) => void) {
  const data = new Float64Array(22)
  const tick = (ctx: PartContext) => {
    const p = ctx.params
    const tag = p.tag as string, lamp = p.lampTag as string
    data[0] = ctx.dt
    data[1] = +ctx.used()
    data[2] = Number(p.emergencyStop)
    data[3] = Number(p.momentary)
    data[4] = Number(p.startStruck)
    data[5] = Number(p.startPressed)
    data[6] = Number(p.normallyClosed)
    data[7] = p.lampSource === 'on' ? 1 : p.lampSource === 'off' ? 2 : p.lampSource === 'tag' ? 3 : 0
    data[8] = Number(!!lamp && ctx.readTag(lamp))
    data[9] = tag && ctx.tagDriven(tag) ? +ctx.readTag(tag) : NaN
    run(data)
    ctx.lamps.cap = !!data[16]
    if (data[18]) ctx.again()
    const depth = data[15]!, turn = data[21]!
    ctx.setSubPose('cap', turn === 0 ? { position: [0, 0, depth] }
      : { position: [data[19]!, data[20]!, depth], rotation: [0, 0, turn] })
    if (tag) ctx.writeTag(tag, !!data[17])
  }
  return { tick, state: data }
}

export function compileBuiltin(source: string, def: PartDefinition, seed: number, params: PartContext['params']): Builtin | undefined {
  if (passiveOipPart(def)) return { kind: 'passive' }
  const kind = oipController(def)?.kind ?? recognize(source)
  switch (kind) {
    case 'passive': return { kind }
    case 'agv': return { kind, ...agv(runner(1), def, params) }
    case 'dispenser': return { kind, ...dispenser(runner(2)) }
    case 'wrapper': return { kind, ...wrapper(runner(3)) }
    case 'button': return { kind, ...button(runner(4)) }
    case 'gantry': return { kind, ...gantry(runner(5), def) }
    case 'boxFeed':
    case 'palletFeed': return { kind, ...feed(runner(6), seed, kind === 'palletFeed') }
    case 'robot': return { kind, tick: ctx => ctx.robot!.step() }
    case 'camera': {
      const run = runner(7)
      const data = new Float64Array(2)
      return { kind, state: data, tick(ctx) {
        data[0] = Number(ctx.params.tiltDeg)
        run(data)
        ctx.joints.tilt = data[1]!
        // This host takes no pictures, so the tags stay as the Rust camera has them before its first one.
        for (const key of CAMERA_FLAGS) if (ctx.params[key]) ctx.writeTag(ctx.params[key] as string, false)
        for (const key of CAMERA_NUMBERS) if (ctx.params[key]) ctx.writeTag(ctx.params[key] as string, 0)
        for (const key of CAMERA_TEXTS) if (ctx.params[key]) ctx.writeText(ctx.params[key] as string, '')
      } }
    }
  }
}
