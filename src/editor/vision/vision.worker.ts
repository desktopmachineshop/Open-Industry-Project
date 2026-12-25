// Reads the QR codes and finds the boxes in a Vision Camera's picture, off the page. The decoder is first-party glue
// round a WebAssembly module, and it only sees pictures that the view drew, so it is not under SES lockdown.

import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'
import { MAX_LABEL, MAX_READS } from '../../core/vision/cameraResult'
import { readPicture, type DecodedCode } from '../../core/vision/picture'
import type { PictureAsk, PictureReply } from './visionReader'

prepareZXingModule({ overrides: { locateFile: () => wasmUrl } })

self.onmessage = async (e: MessageEvent<PictureAsk>) => {
  const { id, lens, surface, rgba, mm } = e.data
  try {
    const reading = readPicture(rgba ? await decode(rgba, lens.width, lens.height) : [], lens, surface, mm)
    // the pictures go back too, for the Inspector to show
    self.postMessage({ id, reading, rgba, mm } satisfies PictureReply, { transfer: [rgba, mm].flatMap((a) => (a ? [a.buffer] : [])) })
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) } satisfies PictureReply)
  }
}

async function decode(rgba: Uint8Array<ArrayBuffer>, width: number, height: number): Promise<DecodedCode[]> {
  const image = { data: new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), width, height, colorSpace: 'srgb' } as ImageData
  const found = await readBarcodes(image, { formats: ['QRCode'], tryHarder: true, maxNumberOfSymbols: MAX_READS })
  return found.filter((r) => r.text.trim() !== '').map((r) => {
    const { topLeft, topRight, bottomRight, bottomLeft } = r.position
    return {
      text: r.text.slice(0, MAX_LABEL),
      corners: [topLeft, topRight, bottomRight, bottomLeft].map((p): [number, number] => [p.x, p.y]),
      // a QR code of version n has 17 + 4n modules a side
      modules: 17 + 4 * (Number.parseInt(r.version, 10) || 1),
    }
  })
}
