import { describe, expect, it } from 'vitest'
import { LEGACY_BOOK_API, bookApiUrl, resolveBookApi } from './bookApi'

describe('resolveBookApi', () => {
  it('defaults to direct RPC mode when unset or explicitly disabled', () => {
    expect(resolveBookApi(undefined)).toBe('')
    expect(resolveBookApi('')).toBe('')
    expect(resolveBookApi('   ')).toBe('')
    expect(resolveBookApi('off')).toBe('')
    expect(resolveBookApi('OFF')).toBe('')
    expect(resolveBookApi('none')).toBe('')
    expect(resolveBookApi('false')).toBe('')
  })

  it('strips trailing slashes from configured API origins', () => {
    expect(resolveBookApi('http://localhost:8080/')).toBe('http://localhost:8080')
    expect(resolveBookApi(` ${LEGACY_BOOK_API}/// `)).toBe(LEGACY_BOOK_API)
  })
})

describe('bookApiUrl', () => {
  it('leaves standalone API paths unchanged and rewrites legacy host paths', () => {
    expect(bookApiUrl('http://localhost:8080', '/book/pool/history?market=ETH')).toBe('http://localhost:8080/book/pool/history?market=ETH')
    expect(bookApiUrl(LEGACY_BOOK_API, '/book/pool/history?market=ETH')).toBe(`${LEGACY_BOOK_API}/labs/book/pool/history?market=ETH`)
    expect(bookApiUrl(LEGACY_BOOK_API, '/book/activity?limit=10')).toBe(`${LEGACY_BOOK_API}/labs/activity?limit=10`)
  })
})
