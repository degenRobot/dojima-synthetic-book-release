// First: the shared stylesheets, theme last; page stylesheets imported by the pages below come after it.
import './labsStyles'
import { useSyncExternalStore } from 'react'
import { LabsMasthead } from './brand/LabsMasthead'
import { Wordmark } from './brand/Wordmark'
import { NetworkChip } from './brand/NetworkChip'
import { WalletButton } from './components/Wallet'
import { ErrorBoundary } from './components/ErrorBoundary'
import { ModeToggle } from './theme/ModeToggle'
import { NAV, resolveRoute } from './routes'
import { LabsHome } from './pages/LabsHome'
import { HowPage } from './pages/HowPage'
import { TradeDesk } from './pages/TradeDesk'
import { LiquidityPage } from './pages/LiquidityPage'
import { PortfolioPage } from './pages/PortfolioPage'
import { Toaster } from './kit/toast'
import { useRefreshOnEvents } from './book/live'

function subscribe(update: () => void) {
  window.addEventListener('hashchange', update)
  return () => window.removeEventListener('hashchange', update)
}

export default function App() {
  useRefreshOnEvents()
  const route = useSyncExternalStore(subscribe, () => resolveRoute(window.location.hash))
  const section = route.startsWith('/trade/') ? '/trade' : route
  return (
    <div className="desk desk-app">
      <LabsMasthead />
      <header className="desk-nav">
        <Wordmark surface="Synthetic Book" href={'#' + NAV[0][0]} />
        <nav className="mono-nav" aria-label="Main navigation">
          {NAV.map(([path, label]) => (
            <a key={path} href={'#' + path} aria-current={section === path ? 'page' : undefined}>{label}</a>
          ))}
        </nav>
        <div className="connect">
          <NetworkChip network="testnet" />
          <ModeToggle />
          <WalletButton anyChain />
        </div>
      </header>
      <main className={`desk-main labs${section === '/trade' ? ' labs-trade' : route === '/home' ? ' labs-home' : route === '/how' ? ' labs-how' : ''}`}>
        <ErrorBoundary scope="Synthetic Book" resetKey={section}>
          {route.startsWith('/trade') ? <TradeDesk route={route} /> : route === '/liquidity' ? <LiquidityPage /> : route === '/portfolio' ? <PortfolioPage /> : route === '/how' ? <HowPage /> : <LabsHome />}
        </ErrorBoundary>
      </main>
      <Toaster />
      <footer className="desk-footer">
        <span>RISE testnet, chain 11155931 · test funds only</span>
        {import.meta.env.BASE_URL !== '/' && (
          <>
            <a href="/">All Labs</a>
            <a href="/hooks/">Hooks</a>
          </>
        )}
        <a href="https://github.com/degenRobot/rise-improvement-proposals" rel="noopener">
          RIPs ↗
        </a>
        <a href="https://www.dojima-fi.xyz">Dojima Finance</a>
      </footer>
    </div>
  )
}
