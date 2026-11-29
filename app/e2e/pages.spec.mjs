import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const markets = JSON.parse(readFileSync(new URL('markets.json', import.meta.url), 'utf8'))
const routes = [ ['home', '/home', 'Synthetic Book'], ['eth', '/trade/eth/synthetic', 'Trade ETH/USDC'], ['btc', '/trade/btc/synthetic', 'Trade BTC/USDC'], ['liquidity', '/liquidity', 'Liquidity'], ['portfolio', '/portfolio', 'Portfolio'], ['how', '/how', 'How the Synthetic Book works'] ]

for (const [size, viewport] of [
  ['desktop', { width: 1440, height: 1000 }],
  ['phone', { width: 390, height: 844 }],
]) {
  for (const colorScheme of ['light', 'dark']) {
    test(`standalone routes on ${size} in ${colorScheme}`, async ({ page }, info) => {
      await page.setViewportSize(viewport)
      await page.emulateMedia({ colorScheme })
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      const marketReads = []
      await page.route('**/risex-testnet/v1/**', async (route) => {
        const url = new URL(route.request().url())
        if (url.pathname.endsWith('/markets')) {
          marketReads.push(url.pathname)
          return route.fulfill({ json: markets })
        }
        if (url.pathname.endsWith('/orderbook')) {
          const market = markets.data.markets.find((row) => String(row.market_id) === url.searchParams.get('market_id'))
          const mid = Number(market?.mark_price ?? 2000)
          const level = (price) => ({ price: price.toFixed(2), quantity: '1', order_count: 1 })
          return route.fulfill({ json: { data: { bids: [level(mid * 0.9995)], asks: [level(mid * 1.0005)] } } })
        }
        return route.fulfill({ status: 404, json: { error: 'No fixture for this route' } })
      })
      for (const [name, path, title] of routes) {
        await page.goto(`/#${path}`)
        await expect(page.getByRole('main').getByRole('heading', { level: 1, name: title, exact: true })).toBeAttached()
        await expect(page.getByTestId('section-error')).toHaveCount(0)
        await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible()
        const headerBackground = colorScheme === 'dark' ? 'rgba(13, 11, 10, 0.84)' : 'rgba(248, 245, 238, 0.86)'
        await expect(page.getByRole('banner')).toHaveCSS('background-color', headerBackground)
        if (name === 'how') {
          await expect(page.getByRole('link', { name: /^Source code/ })).toHaveAttribute('href', 'https://github.com/degenRobot/dojima-synthetic-book-release')
          await expect(page.getByRole('link', { name: /^The queue design/ })).toHaveAttribute('href', 'https://github.com/degenRobot/dojima-synthetic-book-release/blob/main/docs/design/synthetic-book-queue.md')
          await expect(page.getByRole('link', { name: /^Fee models/ })).toHaveAttribute('href', 'https://github.com/degenRobot/dojima-synthetic-book-release/blob/main/docs/research/fee-models-2026-11.md')
        }
        await page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled', fullPage: true })
      }
      const theme = page.getByRole('button', { name: 'Dark mode' })
      await expect(theme).toHaveAttribute('aria-pressed', String(colorScheme === 'dark'))
      await theme.click()
      await expect(theme).toHaveAttribute('aria-pressed', String(colorScheme !== 'dark'))
      const switchedBackground = colorScheme === 'dark' ? 'rgba(248, 245, 238, 0.86)' : 'rgba(13, 11, 10, 0.84)'
      await expect(page.getByRole('banner')).toHaveCSS('background-color', switchedBackground)
      expect(marketReads.length).toBeGreaterThan(0)
      expect(errors).toEqual([])
    })
  }
}
