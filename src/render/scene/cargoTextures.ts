export const CARGO_BOX_TEXTURES = {
  color: '/textures/BoxCardboard.webp',
  normal: '/textures/BoxCardboardNormal.webp',
  roughness: '/textures/BoxCardboardRoughness.webp',
} as const

/** The Christmas wrappings of the demo scene's boxes. A box with its own colour takes the first, which is white. */
export const PRESENT_PAPERS = [
  '/textures/PresentSilver.webp', '/textures/PresentRed.webp', '/textures/PresentGreen.webp', '/textures/PresentCandy.webp',
] as const

/** Every paper has the same ribbon and bow, so they share this relief and gloss. */
export const PRESENT_RELIEF = {
  normal: '/textures/PresentNormal.webp',
  roughness: '/textures/PresentRoughness.webp',
} as const

export const POLYBAG_TEXTURES = {
  color: '/textures/Polybag.webp',
  normal: '/textures/PolybagNormal.webp',
  roughness: '/textures/PolybagRoughness.webp',
} as const

export const PALLET_TEXTURES = {
  color: '/textures/PalletWood.webp',
  normal: '/textures/PalletWoodNormal.webp',
  roughness: '/textures/PalletWoodRoughness.webp',
} as const
