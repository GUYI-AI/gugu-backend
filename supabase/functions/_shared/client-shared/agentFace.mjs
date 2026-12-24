// @@@agent-face — an ordinary agent's face, decided and drawn the same way everywhere: the window's faces
// (lib/identityFace.ts) and the backend's agent face function (a byte-identical pinned copy of this file and
// avatarPalette.mjs). Its uploaded picture, else Boring Avatars' beam seeded by the stable id. A stored assistant-look
// address is not a picture: looks belong to the assistant alone, so an ordinary agent with one shows the beam.
import { AVATAR_FEATURE_COLOR, AVATAR_PALETTE, avatarColorIndex } from './avatarPalette.mjs'

/** All built-in v1 looks, including older URLs without expression parameters. Custom images stay custom. */
export function isLookAvatarUrl(avatar) {
  if (!avatar) return false
  try {
    const url = new URL(avatar)
    return (url.protocol === 'https:' || url.protocol === 'http:') && /\/agent-look\/v1\/[^/]+$/.test(url.pathname)
  } catch {
    return false
  }
}

// Boring Avatars' beam variant (MIT, boringdesigners/boring-avatars 2.0.4; see THIRD_PARTY_NOTICES.md), ported so the
// face takes the identity's own colour: geometry and hashing are unchanged, so every agent keeps its shape.
const BEAM = 36
const digit = (n, place) => Math.floor((n / 10 ** place) % 10)
const unit = (n, range, place) => (place && digit(n, place) % 2 === 0 ? -(n % range) : n % range)

/** An ordinary agent's default face (no uploaded picture): one SVG on every host, seeded by the stable id. */
export function agentBeamSvg(id, theme) {
  let n = 0
  for (let i = 0; i < id.length; i++) n = ((n << 5) - n + id.charCodeAt(i)) | 0
  n = Math.abs(n)
  const { body, background } = AVATAR_PALETTE[avatarColorIndex(id)][theme]
  const ink = AVATAR_FEATURE_COLOR
  const x0 = unit(n, 10, 1), y0 = unit(n, 10, 2)
  const x = x0 < 5 ? x0 + BEAM / 9 : x0, y = y0 < 5 ? y0 + BEAM / 9 : y0
  const mouthSpread = unit(n, 3), eyeSpread = unit(n, 5)
  const mouth = !(digit(n, 2) % 2)
    ? `<path d="M15 ${19 + mouthSpread}c2 1 4 1 6 0" stroke="${ink}" fill="none" stroke-linecap="round"/>`
    : `<path d="M13,${19 + mouthSpread} a1,0.75 0 0,0 10,0" fill="${ink}"/>`
  // The mask is luminance: opaque white keeps the face, whatever the theme.
  return `<svg viewBox="0 0 ${BEAM} ${BEAM}" fill="none" xmlns="http://www.w3.org/2000/svg" width="256" height="256">`
    + `<mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="${BEAM}" height="${BEAM}"><rect width="${BEAM}" height="${BEAM}" rx="${BEAM * 2}" fill="#FFFFFF"/></mask>`
    + `<g mask="url(#m)"><rect width="${BEAM}" height="${BEAM}" fill="${background}"/>`
    + `<rect x="0" y="0" width="${BEAM}" height="${BEAM}" transform="translate(${x} ${y}) rotate(${unit(n, 360)} ${BEAM / 2} ${BEAM / 2}) scale(${1 + unit(n, BEAM / 12) / 10})" fill="${body}" rx="${!(digit(n, 1) % 2) ? BEAM : BEAM / 6}"/>`
    + `<g transform="translate(${x > BEAM / 6 ? x / 2 : unit(n, 8, 1)} ${y > BEAM / 6 ? y / 2 : unit(n, 7, 2)}) rotate(${unit(n, 10, 3)} ${BEAM / 2} ${BEAM / 2})">`
    + `${mouth}<rect x="${14 - eyeSpread}" y="14" width="1.5" height="2" rx="1" stroke="none" fill="${ink}"/><rect x="${20 + eyeSpread}" y="14" width="1.5" height="2" rx="1" stroke="none" fill="${ink}"/>`
    + `</g></g></svg>`
}
