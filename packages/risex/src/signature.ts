import { hexToBytes, type Hex } from 'viem'

/**
 * `permit.signature` is a protobuf bytes field, so REST wants base64. The API accepts the 65-byte
 * r || s || v form directly. Account and signer signatures on setup endpoints stay 0x hex.
 */
export function signatureToBase64(sig: Hex): string {
  const bytes = hexToBytes(sig)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}
