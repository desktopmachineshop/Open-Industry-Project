import { encode } from 'uqr'

/** A text's QR code as black on a white label of `size` texels. The code's own white border is four modules wide. */
export function codeCanvas(text: string, size: number): HTMLCanvasElement {
  const { size: modules, data } = encode(text, { ecc: 'M', border: 4 })
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, size, size)
  ctx.fillStyle = '#000'
  // whole texels a module, so that every module has the same width
  const scale = Math.max(1, Math.floor(size / modules))
  const at = Math.floor((size - scale * modules) / 2)
  data.forEach((row, y) => row.forEach((dark, x) => { if (dark) ctx.fillRect(at + x * scale, at + y * scale, scale, scale) }))
  return canvas
}
