import type { Address, Hex, TypedDataDomain } from 'viem'
import type { Eip712DomainResponse } from './types'

/** RISEx signs everything under one domain whose verifyingContract is the Authorization contract. */
export function toTypedDataDomain(d: Eip712DomainResponse): TypedDataDomain {
  return {
    name: d.name,
    version: d.version,
    chainId: Number(d.chain_id),
    verifyingContract: d.verifying_contract,
  }
}

export enum Permission {
  None = 0,
  All = 1,
  Perps = 2,
  Spot = 3,
  MoveFund = 4,
}

/** The permit that wraps every trading action. Signed by the session key; `target` is the router. */
export const verifyWitnessTypes = {
  VerifyWitness: [
    { name: 'account', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'hash', type: 'bytes32' },
    { name: 'nonceAnchor', type: 'uint48' },
    { name: 'nonceBitmap', type: 'uint8' },
    { name: 'deadline', type: 'uint32' },
  ],
} as const

export type VerifyWitnessMessage = {
  account: Address
  target: Address
  hash: Hex
  nonceAnchor: number
  nonceBitmap: number
  deadline: number
}

/**
 * The session key's consent to drop its own `All` permission so a key can be narrowed to `Perps`:
 * RISEx registers every key with `All` first.
 */
export const disablePermissionTypes = {
  DisablePermission: [
    { name: 'account', type: 'address' },
    { name: 'signer', type: 'address' },
    { name: 'permission', type: 'uint8' },
    { name: 'nonceAnchor', type: 'uint48' },
    { name: 'nonceBitmap', type: 'uint8' },
  ],
} as const

export type DisablePermissionMessage = {
  account: Address
  signer: Address
  permission: Permission
  nonceAnchor: number
  nonceBitmap: number
}
