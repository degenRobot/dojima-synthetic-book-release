import './labs-masthead.css'
import { links } from '../config/links'

const base = import.meta.env.BASE_URL
const labsRoot = base === '/' ? 'https://labs.dojima-fi.xyz' : ''
const background = links.site + '/background'
const navigation = [
  { path: '/', label: 'Labs' },
  { path: '/book/', label: 'Synthetic Book' },
  { path: '/hooks/', label: 'Hooks' },
]

export function LabsMasthead() {
  const navLinks = navigation.map(({ path, label }) => (
    <a key={path} href={labsRoot + path} aria-current={path === '/book/' ? 'page' : undefined}>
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
        <nav className="labs-masthead-links" aria-label="Labs navigation">
          {navLinks}
        </nav>
        <a className="labs-masthead-button" href={background}>Background</a>
        <a className="labs-masthead-button labs-masthead-primary" href={labsRoot + '/'}>Open Labs</a>
        <details className="labs-masthead-menu">
          <summary className="labs-masthead-button labs-masthead-primary">Labs menu</summary>
          <nav aria-label="Labs menu">
            {navLinks}
            <a href={background}>Background</a>
          </nav>
        </details>
      </div>
    </header>
  )
}
