import { column, plus, unit } from '../../core/geometry/affine'
import { cameraId, resolveCamera } from '../../core/parts/partCamera'
import type { CameraFeedInfo, CameraFrame, PictureTicket } from '../api'
import type { Factory } from './factory'
import { poseOf, Projection } from './projection'

type Capture = (view: Float32Array, width: number, height: number) => Promise<Uint8Array<ArrayBuffer>>
type CaptureDepth = (view: Float32Array, width: number, height: number, far: number, noise: number, seed: number) => Promise<Uint16Array<ArrayBuffer>>
type Send = (view: Float32Array, width: number, height: number, to: PictureTicket, depth: { far: number; noise: number; seed: number } | undefined) => Promise<void>

const seed = () => (Math.random() * 0xffffffff) >>> 0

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

  capture(id: string): Promise<CameraFrame | null> {
    const previous = this.pending.get(id)
    if (previous) return previous
    const camera = this.cameras.get(id)
    const view = camera && this.view(camera)
    if (!view) return Promise.resolve(null)
    const { width, height, far, depth, noise } = camera
    const promise = (depth
      ? this.readDepth(view, width, height, far, noise, seed())
          .then((mm): CameraFrame | null => this.cameras.get(id) === camera ? { camera, mm } : null)
      : this.read(view, width, height)
          .then((rgba): CameraFrame | null => this.cameras.get(id) === camera ? { camera, rgba } : null)
    ).finally(() => this.pending.delete(id))
    this.pending.set(id, promise)
    return promise
  }

  /** Several of one camera can be on their way at a time, each as the scene is when it is asked for. */
  async send(id: string, to: PictureTicket): Promise<boolean> {
    const camera = this.cameras.get(id)
    const view = camera && this.view(camera)
    if (!view) return false
    const { width, height, far, depth, noise } = camera
    await this.forward(view, width, height, to, depth ? { far, noise, seed: seed() } : undefined)
    return true
  }

  private view(camera: CameraFeedInfo): Float32Array | undefined {
    const machine = this.factory.machines.get(camera.partId)
    if (!machine) return
    const { width, height, fovDeg, near, far } = camera
    const world = machine.world(camera.link)
    const eye = column(world, 3)
    const pose = poseOf(eye, plus(eye, unit(column(world, 2))))
    return new Projection(pose, 'perspective', { left: 0, top: 0, width, height }, fovDeg, unit(column(world, 1)), near, far).matrix
  }
}
