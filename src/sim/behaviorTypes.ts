import type { ZoneMix } from '../core/frame'
import type { SubPose } from '../core/rig/rigPose'
import type { Interlocks } from './conveyorState'

/** A PLC tag value crossing the behavior boundary: BOOL or a number (INT/REAL). */
export type TagVal = number | boolean | string

/** A mark a machine leaves on cargo (ctx.mark). */
export type CargoMark = number | boolean | string

/** A sensor beam's nearest-cargo result for this tick, handed in by the host. */
export type BeamHit = {
  hit: boolean
  distance: number
  color: [number, number, number]
  marks?: Readonly<Record<string, CargoMark>>
}

/** A cargo-spawn request this tick; the host fulfills it after step(). */
export type SpawnReq = {
  part?: string
  params?: Record<string, number | boolean | string>
  kind?: 'box' | 'pallet' | 'tote'
  size?: [number, number, number]
  color?: [number, number, number]
  mass?: number
  offset?: [number, number, number]
  yaw?: number
  tumble?: [number, number, number, number]
  /** Called once the item exists. An item with it waits until its space is clear. */
  placed?: () => void
  marks?: Record<string, CargoMark>
  base?: true
}

/** One product-state request (ctx.mark / dress / join / become), applied by the host in call order after the tick. */
export type CargoOp =
  | { op: 'mark'; zone: string; key: string; value: CargoMark }
  | { op: 'markHit'; beam: string; key: string; value: CargoMark }
  | { op: 'massHit'; beam: string; kg: number }
  | { op: 'dress'; zone: string; id: string; material: string; opacity?: number; upTo?: number; web?: { link: string; offset: [number, number, number]; height: number } }
  | { op: 'join'; zone: string }
  | { op: 'become'; zone: string; part: string }

/** One deck's own drive this tick (ctx.setDeckDrive): a speed along the deck's way, a world velocity, or a turn about a world point. */
export type DeckDriveOut =
  | { kind: 'speed'; speed: number; heading?: number }
  | { kind: 'velocity'; vx: number; vy: number; vz: number }
  | { kind: 'arc'; cx: number; cz: number; omega: number }

/** What ctx.countTravel hands the host: the speed, the tags' keys ('' for one the part did not name) and the pitch. */
export interface TravelAsk {
  speed: number
  encoderKey: string
  pulseKey: string
  pitch: number
}

/** The host can reuse this input each tick. Replace the tag table whenever a value changes. */
export interface BehaviorInput {
  simTime?: number
  position?: [number, number, number]
  forward?: [number, number, number]
  tags?: Record<string, TagVal>
  driven?: Record<string, TagVal>
  beams?: Record<string, BeamHit>
  beamBoxes?: import('./worldTypes').BehaviorRecord['beamBoxes']
  /** The printed text of this attribute that a reading head sees on the item crossing its scan line, or ''. */
  readCode?: (attribute: string) => string
  zones?: Record<string, number>
  zoneAges?: Record<string, number>
  zoneMarks?: Record<string, Record<string, number>>
  zoneMix?: Record<string, ZoneMix>
  weights?: Record<string, number>
  contacts?: Record<string, boolean>
  joints?: Record<string, number>
  grips?: Record<string, boolean>
  gripWidths?: Record<string, number>
  used?: boolean
  usedLinks?: string[]
  conveyorSpeeds?: Interlocks
}

/** The per-tick commands a behavior emits. */
export interface BehaviorOutput {
  surfaceVelocity?: [number, number, number]
  tags: Record<string, TagVal>
  logicTags?: import('./signalNames').LogicTags
  joints: Record<string, number>
  grips: Record<string, boolean>
  lamps: Record<string, boolean>
  values: Record<string, number | boolean>
  displays: Record<string, number | boolean | string>
  subPoses: Record<string, SubPose>
  spawns: SpawnReq[]
  despawns: string[]
  cargoOps?: CargoOp[]
  drive?: { forward: number; turn: number }
  arc?: { cx: number; cz: number; omega: number }
  deckSpeed?: number | number[]
  deckDrives?: Record<string, DeckDriveOut>
  copySpeeds?: Record<string, number[]>
  travel?: TravelAsk
  robotFailed?: string
  idle?: boolean
  readSpeeds?: boolean
  readZoneDetails?: boolean
}
