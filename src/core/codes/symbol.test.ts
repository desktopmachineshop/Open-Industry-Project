import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { beforeAll, expect, it } from 'vitest'
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'
import type { PrintedCodeType } from './printedCode'
import { codeSymbol, MAX_MODULES, type CodeSymbol } from './symbol'

// The decoder is another project's code, so it checks the symbols against the standards and not against the encoder.
beforeAll(async () => {
  const bytes = readFileSync(createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm'))
  await prepareZXingModule({ overrides: { wasmBinary: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer }, fireImmediately: true })
})

function made(type: PrintedCodeType, text: string): CodeSymbol {
  const s = codeSymbol(type, text)
  if (typeof s === 'string') throw Error(type + ' ' + text + ': ' + s)
  return s
}

async function read({ width, height, dark }: CodeSymbol) {
  const unit = 4, rows = height > 1 ? height * unit : 60
  const data = new Uint8ClampedArray(width * unit * rows * 4).fill(255)
  for (let y = 0; y < rows; y++) for (let x = 0; x < width * unit; x++) {
    if (dark[(height > 1 ? Math.floor(y / unit) : 0) * width + Math.floor(x / unit)]) data.fill(0, (y * width * unit + x) * 4, (y * width * unit + x) * 4 + 3)
  }
  return readBarcodes({ data, width: width * unit, height: rows, colorSpace: 'srgb' } as unknown as Parameters<typeof readBarcodes>[0], { tryHarder: false, tryRotate: false, tryInvert: false, tryDownscale: false })
}

it.each([
  ['qr', 'BOX-000123', 'QRCode', 'BOX-000123'],
  ['qr', 'Größe 12 / 箱', 'QRCode', 'Größe 12 / 箱'],
  ['qr', 'x'.repeat(300), 'QRCode', 'x'.repeat(300)],
  ['dataMatrix', 'BOX-000123', 'DataMatrix', 'BOX-000123'],
  ['dataMatrix', 'a longer label, with 40 or so characters', 'DataMatrix', 'a longer label, with 40 or so characters'],
  ['code128', 'BOX-000123', 'Code128', 'BOX-000123'],
  ['code128', '001234567890', 'Code128', '001234567890'],
  ['gs1128', 'BOX-000123', 'Code128', '(91)BOX-000123'],
  ['gs1128', '(01)09521234543213(21)A7', 'Code128', '(01)09521234543213(21)A7'],
] as const)('%s holds %s', async (type, text, format, expected) => {
  const found = await read(made(type, text))
  expect(found.map(f => f.error)).toEqual([''])
  expect(found[0]!.format).toBe(format)
  expect(found[0]!.isMirrored).toBe(false)
  expect(found[0]!.text).toBe(expected)
})

it('draws a QR code the right way up, with its margin', () => {
  const { width, height, dark } = made('qr', 'BOX-000123')
  expect([width, height]).toEqual([29, 29])
  const at = (x: number, y: number) => dark[(y + 4) * width + x + 4]
  // A finder pattern is dark in its middle. The bottom right corner has none.
  expect([at(3, 3), at(17, 3), at(3, 17)]).toEqual([1, 1, 1])
  expect([0, 1, 2, 3, 4, 5, 6].every(x => at(x, 0) && at(x + 14, 0) && at(x, 20))).toBe(true)
  for (let i = 0; i < width; i++) for (let q = 0; q < 4; q++) expect([dark[q * width + i], dark[i * width + q]]).toEqual([0, 0])
})

it('says why a text has no symbol', () => {
  expect(codeSymbol('code128', 'Größe')).toBe('text')
  expect(codeSymbol('gs1128', '(01)12345')).toBe('text')
  expect(codeSymbol('code128', 'A'.repeat(40))).toBe('long')
  expect(codeSymbol('qr', 'x'.repeat(5000))).toBe('long')
  expect(codeSymbol('dataMatrix', 'x'.repeat(5000))).toBe('long')
})

it('fits the text the limit promises', () => {
  expect(made('code128', 'ABCDEFGHIJKLMNOPQR').width).toBeLessThanOrEqual(MAX_MODULES)
  expect(made('gs1128', 'ABCDEFGHIJKLMNO').width).toBeLessThanOrEqual(MAX_MODULES)
})
