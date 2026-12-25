import { column, plus, unit } from '../../core/geometry/affine'
import { cameraId, focalPx, resolveCamera } from '../../core/parts/partCamera'
import type { Lens } from '../../core/vision/lens'
import type { CameraFeedInfo, CameraFrame, PictureTicket } from '../api'
import type { Factory } from './factory'
import { poseOf, Projection } from './projection'

type Capture = (view: Float32Array, width: number, height: number) => Promise<Uint8Array<ArrayBuffer>>
type CaptureDepth = (view: Float32Array, width: number, height: number, far: number, noise: number, seed: number) => Promise<Uint16Array<ArrayBuffer>>
type Send = (view: Float32Array, width: number, height: number, to: PictureTicket, depth: { far: number; noise: number; seed: number } | undefined) => Promise<void>

const seed = () => (Math.random() * 0xffffffff) >>> 0

const copyOf = (f: CameraFrame | null): CameraFrame | null =>
  f && ('mm' in f ? { ...f, mm: f.mm.slice() } : { ...f, rgba: f.rgba.slice() })

/** A camera is attached to its live rig link, looking down local +Z. Sensors never include editor overlays. */
export class Feeds {
  private pending = new Map<string, Promise<CameraFrame | null>>()
  private cameras = new Map<string, CameraFeedInfo>()
  private parts = new Map<string, string[]>()

  constructor(private factory: Factory, private read: Capture, private readDepth: CaptureDepth, private forward: Send) {}

  sync(ids: Iterable<string>) {
    for (const partId of ids) {
      const previous = this.parts.get(partId)
      if (previous) {
        for (const id of previous) this.cameras.delete(id)
        this.parts.delete(partId)
      }
      const machine = this.factory.machines.get(partId)
      if (!machine?.template.rig) continue
      for (const link of machine.template.rig.links) {
        if (!link.camera) continue
        const id = cameraId(partId, link.name)
        this.cameras.set(id, { id, partId, link: link.name, ...resolveCamera(link.camera, machine.template.params) })
        let rows = this.parts.get(partId)
        if (!rows) this.parts.set(partId, rows = [])
        rows.push(id)
      }
    }
  }

  list() { return [...this.cameras.values()] }

  lens(id: string): Lens | null { return this.aim(this.cameras.get(id))?.lens ?? null }

  private aim(camera: CameraFeedInfo | undefined): { matrix: Float32Array; lens: Lens } | null {
    const machine = camera && this.factory.machines.get(camera.partId)
    if (!machine) return null
    const { width, height, fovDeg, near, far } = camera
    const world = machine.world(camera.link)
    const eye = column(world, 3)
    const pose = poseOf(eye, plus(eye, unit(column(world, 2))))
    const p = new Projection(pose, 'perspective', { left: 0, top: 0, width, height }, fovDeg, unit(column(world, 1)), near, far)
    return { matrix: p.matrix, lens: { width, height, focal: focalPx(camera), eye, right: p.right, up: p.up, forward: p.forward } }
  }

  /** A picture that is asked for again while it is on its way is drawn once. Each asker has pixels of its own, since one
   *  may change them or move them to a worker. */
  capture(id: string, asDepth?: boolean): Promise<CameraFrame | null> {
    const camera = this.cameras.get(id)
    const depth = asDepth ?? camera?.depth
    const key = `${depth ? 'depth' : 'colour'} ${id}`
    const previous = this.pending.get(key)
    if (previous) return previous.then(copyOf)
    const aim = this.aim(camera)
    if (!camera || !aim) return Promise.resolve(null)
    const { width, height, far, noise } = camera
    const { matrix, lens } = aim
    const promise = (depth
      ? this.readDepth(matrix, width, height, far, noise, seed())
          .then((mm): CameraFrame | null => this.cameras.get(id) === camera ? { camera, lens, mm } : null)
      : this.read(matrix, width, height)
          .then((rgba): CameraFrame | null => this.cameras.get(id) === camera ? { camera, lens, rgba } : null)
    ).finally(() => this.pending.delete(key))
    this.pending.set(key, promise)
    // The first asker gets the original a turn later, when the copies have been made.
    return promise.then((frame) => frame)
  }

  /** Several of one camera can be on their way at a time, each as the scene is when it is asked for. */
  async send(id: string, to: PictureTicket): Promise<boolean> {
    const camera = this.cameras.get(id)
    const aim = this.aim(camera)
    if (!camera || !aim) return false
    const { width, height, far, depth, noise } = camera
    await this.forward(aim.matrix, width, height, to, depth ? { far, noise, seed: seed() } : undefined)
    return true
  }
}
