import { encodeAbiParameters, keccak256, stringToHex } from 'viem'

export type Builder = Readonly<{ id: number; feePpm: number }>

export function builderConfig(id?: string, fee?: string): Builder | undefined {
  if (!id && !fee) return undefined
  const word = (value: string | undefined) => !!value && /^[1-9]\d*$/.test(value) && Number(value) <= 65535
  if (!word(id) || !word(fee)) throw new Error('Builder ID and fee in ppm must both be integers from 1 to 65535')
  return Object.freeze({ id: Number(id), feePpm: Number(fee) })
}

export function approveBuilderHash(id: number, maxFeePpm: number) {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint16' }, { type: 'uint16' }],
      [keccak256(stringToHex('RISE_APPROVE_BUILDER_FEE_V1')), id, maxFeePpm],
    ),
  )
}
