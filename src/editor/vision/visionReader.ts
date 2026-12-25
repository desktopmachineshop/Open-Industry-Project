// The page's end of the vision worker (vision.worker.ts), started for the first picture.

import type { Lens } from '../../core/vision/lens'
import type { PictureReading } from '../../core/vision/picture'

export interface Picture {
  lens: Lens
  /** the belt's height in the world (m) */
  surface: number
  rgba?: Uint8Array<ArrayBuffer>
  mm?: Uint16Array<ArrayBuffer>
}

export type PictureAsk = Picture & { id: number }
export type PictureReply = { id: number } & ({ reading: PictureReading; rgba?: Uint8Array<ArrayBuffer>; mm?: Uint16Array<ArrayBuffer> } | { error: string })

/** A picture and what is in it. */
export type ReadPicture = Picture & { reading: PictureReading }

export interface PictureReader {
  /** The picture's own arrays move to the reader. Use the ones that come back. */
  read(picture: Picture): Promise<ReadPicture>
  close(): void
}

export function workerReader(): PictureReader {
  let worker: Worker | null = null
  let last = 0
  const waiting = new Map<number, { picture: Picture; done: (p: ReadPicture) => void; fail: (e: Error) => void }>()
  const close = (reason = 'The vision reader was closed') => {
    worker?.terminate()
    worker = null
    for (const { fail } of waiting.values()) fail(Error(reason))
    waiting.clear()
  }
  const start = () => {
    const made = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module', name: 'vision' })
    made.onmessage = (e: MessageEvent<PictureReply>) => {
      const { id, ...reply } = e.data
      const ask = waiting.get(id)
      waiting.delete(id)
      if (!ask) return
      if ('error' in reply) ask.fail(Error(reply.error))
      else ask.done({ lens: ask.picture.lens, surface: ask.picture.surface, ...reply })
    }
    made.onerror = (e) => close(e.message || 'The vision reader could not start')
    return made
  }
  return {
    read(picture) {
      worker ??= start()
      const id = ++last
      return new Promise((done, fail) => {
        waiting.set(id, { picture, done, fail })
        const { rgba, mm } = picture
        worker!.postMessage({ id, ...picture } satisfies PictureAsk, [rgba, mm].flatMap((a) => (a ? [a.buffer] : [])))
      })
    },
    close: () => close(),
  }
}
