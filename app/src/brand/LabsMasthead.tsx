import './labs-masthead.css'
import type { MouseEvent } from 'react'
import { links } from '../config/links'
import { NAV } from '../routes'
import { ModeToggle } from '../theme/ModeToggle'
import { NetworkChip } from './NetworkChip'
import { WalletButton } from '../components/Wallet'

const base = import.meta.env.BASE_URL
const labsRoot = base === '/' ? 'https://labs.dojima-fi.xyz' : ''
const background = links.site + '/background'

function closeMenu(event: MouseEvent<HTMLAnchorElement>) {
  event.currentTarget.closest('details')?.removeAttribute('open')
}

export function LabsMasthead({ section }: { section: string }) {
  const appLinks = NAV.map(([path, label]) => (
    <a key={path} href={'#' + path} aria-current={path === section ? 'page' : undefined} onClick={closeMenu}>
      {label}
    </a>
  ))
  return (
    <header className="labs-masthead">
      <div className="labs-masthead-inner">
        <a className="labs-masthead-brand" href={links.site + '/'} aria-label="Dojima home">
          <img className="labs-masthead-crest" src={base + 'chainsaw.webp'} alt="" width="640" height="194" />
          <span>dojima</span>
        </a>
        <nav className="labs-masthead-nav" aria-label="Main navigation">
          <div className="labs-masthead-links">
            <a href={labsRoot + '/'}>Labs</a>
            <a href={labsRoot + '/hooks/'}>Hooks</a>
            <details className="labs-masthead-dropdown">
              <summary>Synthetic Book</summary>
              <div className="labs-masthead-panel">{appLinks}</div>
            </details>
            <a className="labs-masthead-button" href={background}>Background</a>
          </div>
          <details className="labs-masthead-dropdown labs-masthead-menu">
            <summary className="labs-masthead-button">Menu</summary>
            <div className="labs-masthead-panel">
              <a href={labsRoot + '/'}>Labs</a>
              <a href={labsRoot + '/hooks/'}>Hooks</a>
              {appLinks}
              <a href={background}>Background</a>
            </div>
          </details>
        </nav>
        <div className="labs-masthead-network"><NetworkChip network="testnet" /></div>
        <ModeToggle />
        <WalletButton anyChain />
      </div>
    </header>
  )
}
