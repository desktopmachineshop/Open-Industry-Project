// The cameras of the live link (docs/live-link.md, "Cameras"): the parts' camera links, listed, and a picture from
// one, encoded for the shell to send. The view draws the picture (render/api.ts); nothing is drawn
// while no client asks.

import { applySensor, focalPx } from '../../core/parts/partCamera'
import type { CameraFeedInfo, CameraPicture } from '../../render/api'

export type CameraFormat = 'jpeg' | 'png'

/** A picture as the shell sends it. `time` is the simulated seconds it shows. */
export interface LiveFrame {
  /** the most pictures a second this camera is asked for */
  fps: number
  time: number
  format: CameraFormat
  bytes: Uint8Array
}

/** A camera as listed by GET /v1/cameras: includes pinhole intrinsics in pixels (top-left pixel centre at 0, 0). */
export type LiveCameraInfo = CameraFeedInfo & { fx: number; fy: number; cx: number; cy: number }

/** What the live link asks of the cameras. */
export interface LiveCameras {
  list(): LiveCameraInfo[]
  frame(id: string, format: CameraFormat, quality: number): Promise<LiveFrame | null>
}

/** the canvas pictures are encoded on, kept while their size holds */
let canvas: OffscreenCanvas | null = null

/** A colour picture as the image file a client is sent. */
async function encodeColor(rgba: Uint8Array<ArrayBuffer>, width: number, height: number, format: CameraFormat, quality: number): Promise<Uint8Array> {
  if (canvas?.width !== width || canvas.height !== height) canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no 2D canvas to encode a camera frame')
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), width, height), 0, 0)
  const blob = await canvas.convertToBlob(format === 'png' ? { type: 'image/png' } : { type: 'image/jpeg', quality })
  return new Uint8Array(await blob.arrayBuffer())
}

function withIntrinsics(c: CameraFeedInfo): LiveCameraInfo {
  const f = focalPx(c)
  return { ...c, fx: f, fy: f, cx: c.width / 2 - 0.5, cy: c.height / 2 - 0.5 }
}

/** The address of a camera's pictures for a program that takes RTSP, with the token as its password. */
export const rtspAddress = (server: string, token: string, id: string): string =>
  `${server.replace('://', `://oip:${token}@`)}/${id.split('/').map(encodeURIComponent).join('/')}`

/** The cameras of the parts `feeds` draws. `time`: the simulated seconds now. Depth cameras always emit 16-bit PNG. */
export function liveCameras(feeds: { list(): CameraFeedInfo[]; capture(id: string): Promise<CameraPicture | null> }, time: () => number): LiveCameras {
  return {
    list: () => feeds.list().map(withIntrinsics),
    async frame(id, format, quality) {
      const at = time()
      const frame = await feeds.capture(id)
      if (!frame) return null
      const { width, height, fps } = frame.camera
      if ('mm' in frame) {
        const { encodePng16 } = await import('./png16')
        return { fps, time: at, format: 'png', bytes: encodePng16(frame.mm, width, height) }
      }
      applySensor(frame.rgba, width, height, frame.camera.sensor)
      return { fps, time: at, format, bytes: await encodeColor(frame.rgba, width, height, format, quality) }
    },
  }
}
