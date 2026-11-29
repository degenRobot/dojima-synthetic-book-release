import { createContext, useContext } from 'react'
import type { RisexFeed } from '@dojima/risex'
import { env } from '../config/env'
import { testnetFeed } from './venue'

export type VenueSource = { api: string; feed: () => RisexFeed; network: 'mainnet' | 'testnet' }

export const testnetVenue: VenueSource = { api: env.risexTestnetApi, feed: () => testnetFeed, network: 'testnet' }

const VenueContext = createContext<VenueSource>(testnetVenue)
export const VenueSourceProvider = VenueContext.Provider
export const useVenueSource = () => useContext(VenueContext)
