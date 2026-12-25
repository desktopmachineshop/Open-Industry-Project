// The QR label printed on a box (core/frame.ts LABEL_MARK). The view draws it and the Vision Camera reads it back.

/** The side of the square label on a box `length` by `width` (m): most of the shorter side, up to 200 mm. */
export const codeLabelSize = (length: number, width: number): number => Math.min(0.2, 0.6 * Math.min(length, width))
