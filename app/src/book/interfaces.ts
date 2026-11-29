import { parseAbi, type Abi } from 'viem'
import syntheticBook from './abi/SyntheticQueueBook.json'

const venueErrors = parseAbi([
  'error AccessManagedUnauthorized(address caller)',
  'error AccountNotRegistered(address account)',
])
const withVenue = (abi: unknown) => [...(abi as Abi), ...venueErrors] as Abi

export type ExperimentInterface = { abi: Abi; source: string }

/** The synthetic queue book (testnet proxy 2, upgraded in place from the first design on 13 Nov 2026). */
export const syntheticInterface: ExperimentInterface = { abi: withVenue(syntheticBook.abi), source: syntheticBook.source }
