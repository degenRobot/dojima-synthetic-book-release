import type { NonceState } from './types'

/** RISEx accepts bitmap indices 0..207 within an anchor. */
export const MAX_BITMAP_INDEX = 207

export type NonceSlot = { anchor: number; bitmap: number }

function usedBits(state: NonceState): bigint {
  return BigInt(state.bitmap || '0x0')
}

function isFree(used: bigint, i: number): boolean {
  return ((used >> BigInt(i)) & 1n) === 0n
}

/**
 * Lowest free slot of the current anchor, or the next anchor when it is full. Used for API orders. `reserved`
 * names slots already signed locally whose submission the state does not show yet.
 */
export function lowestFreeSlot(state: NonceState, reserved: (slot: NonceSlot) => boolean = () => false): NonceSlot {
  const anchor = Number(state.nonce_anchor)
  const used = usedBits(state)
  for (let i = 0; i <= MAX_BITMAP_INDEX; i++)
    if (isFree(used, i) && !reserved({ anchor, bitmap: i })) return { anchor, bitmap: i }
  for (let i = 0; i <= MAX_BITMAP_INDEX; i++)
    if (!reserved({ anchor: anchor + 1, bitmap: i })) return { anchor: anchor + 1, bitmap: i }
  throw new Error('No free nonce slot')
}

/**
 * A free slot near the middle of the current anchor, for a session key's pre-signed DisablePermission.
 * API orders consume the lowest slots and the sub-account's own actions the highest, so a slot at either
 * end may be gone by the time registration lands (`InvalidReservedNonce`). The slot must stay in the
 * current anchor, so this never falls through to the next one.
 */
export function middleFreeSlot(state: NonceState): NonceSlot {
  const anchor = Number(state.nonce_anchor)
  const used = usedBits(state)
  const mid = Math.floor((MAX_BITMAP_INDEX + 1) / 2)
  for (let d = 0; d <= mid; d++) {
    for (const i of [mid + d, mid - d]) {
      if (i >= 0 && i <= MAX_BITMAP_INDEX && isFree(used, i)) return { anchor, bitmap: i }
    }
  }
  throw new Error('No free nonce slot in the current anchor')
}
