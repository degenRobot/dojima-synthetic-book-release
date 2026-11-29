import './labs-masthead.css'
import { links } from '../config/links'

const labsRoot = import.meta.env.BASE_URL === '/' ? 'https://labs.dojima-fi.xyz' : ''
const navigation = [
  { href: labsRoot + '/', label: '[ LABS ]', className: 'labs-masthead-testnet' },
  { href: labsRoot + '/book/', label: '[ SYNTHETIC BOOK ]' },
  { href: labsRoot + '/hooks/', label: '[ HOOKS ]' },
  { href: links.site + '/background', label: '[ BACKGROUND ]', className: 'labs-masthead-background' },
  { href: 'https://x.com/dojimafi', label: '[ X ↗ ]' },
]

export function LabsMasthead() {
  const navLinks = navigation.map(({ href, label, className }) => (
    <a
      key={href}
      href={href}
      className={className}
      aria-current={href === labsRoot + '/book/' ? 'page' : undefined}
      title={label === '[ LABS ]' ? 'Testnet experiments' : undefined}
    >
      {label}
    </a>
  ))
  return (
    <header className="labs-masthead">
      <a className="labs-masthead-brand" href={links.site + '/'} aria-label="Dojima home">
        DOJIMA
      </a>
      <nav className="labs-masthead-links" aria-label="Labs navigation">
        {navLinks}
      </nav>
      <details className="labs-masthead-menu">
        <summary>[ MENU ]</summary>
        <nav aria-label="Labs menu">{navLinks}</nav>
      </details>
    </header>
  )
}
