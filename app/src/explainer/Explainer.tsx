/**
 * The long-form page kit from the Dojima design system: a hero, a sticky section index (chips on narrow screens)
 * with a reading-progress rail, numbered section heads, reveal-on-scroll blocks, short facts and Details folds.
 * Styles are in explainer.css, scoped to `.xp`. Reveals run only under `prefers-reduced-motion: no-preference`;
 * reduced motion shows everything at once.
 *
 * Hash routing: these apps route on `#/path`, so a section's address is `#<base>/<section>` (for example
 * `#/how/rules`), never a bare `#rules`. Pass the page's route as `base`.
 */
import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { cx, useFirstView } from './Diagram'
import './explainer.css'

export interface Section {
  id: string
  title: string
  /** The chip label on phones */
  short: string
  /** Not live yet: the index marks it with `soon` */
  later?: boolean
}

export const reduced = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
export const pad2 = (n: number) => String(n).padStart(2, '0')

/** The section a hash such as `#/how/rules` names, or an old id through `alias`. */
export function sectionFromHash(sections: readonly Section[], base: string, hash: string, alias: Record<string, string> = {}): string | undefined {
  const h = decodeURIComponent(hash.replace(/^#/, ''))
  if (!h.startsWith(`${base}/`)) return undefined
  const id = h.slice(base.length + 1)
  return sections.find((s) => s.id === id)?.id ?? alias[id]
}

/**
 * The section being read: the last one whose top has passed a line a third of the way down the screen, or the first
 * section while the reader is above them all (the hero). Worked out from positions on every scroll, so a jump to the
 * top or across several sections lands on the right one.
 */
export function activeSectionAt(tops: readonly { id: string; top: number }[], line: number): string | undefined {
  let current = tops[0]?.id
  for (const t of tops) if (t.top <= line) current = t.id
  return current
}

export function useActiveSection(sections: readonly Section[], base: string, alias?: Record<string, string>): string {
  const [active, setActive] = useState<string>(
    () => (typeof location !== 'undefined' ? sectionFromHash(sections, base, location.hash, alias) : undefined) ?? sections[0].id,
  )
  useEffect(() => {
    let frame = 0
    const update = () => {
      frame = 0
      const tops = sections.flatMap((s) => {
        const el = document.getElementById(s.id)
        return el ? [{ id: s.id, top: el.getBoundingClientRect().top }] : []
      })
      const id = activeSectionAt(tops, window.innerHeight * 0.35)
      if (id) setActive(id)
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [sections])
  return active
}

/** A deep link such as `#/how/rules` lands on its section once laid out, also when followed from the same page. */
export function useHashLanding(sections: readonly Section[], base: string, alias?: Record<string, string>) {
  useEffect(() => {
    const land = () => {
      const id = sectionFromHash(sections, base, location.hash, alias)
      if (!id) return
      window.setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }), 60)
    }
    land()
    window.addEventListener('hashchange', land)
    return () => window.removeEventListener('hashchange', land)
  }, [sections, base, alias])
}

function go(e: MouseEvent<HTMLAnchorElement>, base: string, id: string) {
  const el = document.getElementById(id)
  if (!el) return
  e.preventDefault()
  el.scrollIntoView({ behavior: reduced() ? 'auto' : 'smooth', block: 'start' })
  // replaceState fires no hashchange, so the router stays on this page
  history.replaceState(history.state, '', `${location.pathname}${location.search}#${base}/${id}`)
}

/** Reading progress through the article, 0 to 1, for the index rail. */
function useProgress(art: RefObject<HTMLElement | null>, rail: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = art.current
    const bar = rail.current
    if (!el || !bar) return
    let raf = 0
    const read = () => {
      raf = 0
      const r = el.getBoundingClientRect()
      const vh = innerHeight
      const p = Math.max(0, Math.min(1, (vh * 0.4 - r.top) / Math.max(1, r.height - vh * 0.4)))
      bar.style.setProperty('--p', p.toFixed(3))
    }
    const on = () => {
      if (!raf) raf = requestAnimationFrame(read)
    }
    addEventListener('scroll', on, { passive: true })
    read()
    return () => {
      removeEventListener('scroll', on)
      cancelAnimationFrame(raf)
    }
  }, [art, rail])
}

/** The section index: a sticky list beside the article, a chip bar on narrow screens. `later` sections carry `soon`. */
export function Index({
  sections,
  active,
  art,
  base,
  soon = 'Soon',
}: {
  sections: readonly Section[]
  active: string
  art: RefObject<HTMLElement | null>
  base: string
  soon?: string
}) {
  const nav = useRef<HTMLElement>(null)
  const ol = useRef<HTMLOListElement>(null)
  useProgress(art, nav)
  // as a chip bar the list scrolls sideways: keep the current chip in view without moving the page
  useEffect(() => {
    const list = ol.current
    const cur = list?.querySelector<HTMLElement>('[aria-current="true"]')
    if (!list || !cur || list.scrollWidth <= list.clientWidth) return
    const left = cur.offsetLeft - list.offsetLeft - (list.clientWidth - cur.offsetWidth) / 2
    list.scrollTo({ left, behavior: reduced() ? 'auto' : 'smooth' })
  }, [active])
  return (
    <nav ref={nav} className="xp-index" aria-label="On this page">
      <p className="xp-index__k">On this page</p>
      <ol ref={ol}>
        {sections.map((s, i) => (
          <li key={s.id}>
            <a href={`#${base}/${s.id}`} onClick={(e) => go(e, base, s.id)} aria-current={active === s.id ? 'true' : undefined}>
              <span className="n">{pad2(i + 1)}</span>
              <span className="l">{s.title}</span>
              <span className="s">{s.short}</span>
              {s.later ? <span className="soon">{soon}</span> : null}
            </a>
          </li>
        ))}
      </ol>
      <div className="xp-index__rail" aria-hidden="true">
        <i />
      </div>
    </nav>
  )
}

/** Rises in the first time it scrolls into view. */
export function Rv({ as: As = 'div', className, delay, children }: { as?: 'div' | 'dl'; className?: string; delay?: number; children: ReactNode }) {
  const [ref, seen] = useFirstView<HTMLDivElement>()
  const Tag = As as 'div'
  return (
    <Tag ref={ref} className={cx('xp-rv', seen && 'is-in', className)} style={delay ? ({ '--d': `${delay}ms` } as CSSProperties) : undefined}>
      {children}
    </Tag>
  )
}

/** A numbered section head: number, kicker, title and one short paragraph. */
export function Head({ n, kicker, title, extra, children }: { n: number; kicker: string; title: ReactNode; extra?: ReactNode; children?: ReactNode }) {
  return (
    <Rv className="xp-sec__head">
      <span className="xp-num" aria-hidden="true">
        {pad2(n)}
      </span>
      <div>
        <p className="xp-kicker">
          {kicker}
          {extra}
        </p>
        <h2 className="xp-h2">{title}</h2>
        {children ? <p className="xp-p">{children}</p> : null}
      </div>
    </Rv>
  )
}

export function Sec({ id, className, children }: { id: string; className?: string; children: ReactNode }) {
  return (
    <section id={id} className={cx('xp-sec', className)}>
      {children}
    </section>
  )
}

/** Short facts in a row: label over value. */
export function Facts({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <Rv as="dl" className="xp-facts">
      {items.map(([k, v], i) => (
        <div key={i}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </Rv>
  )
}

/** A fold: a summary line that opens to the detail. */
export function Fold({ summary, children, open }: { summary: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details className="xp-details" open={open}>
      <summary>
        <span>{summary}</span>
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </summary>
      <div className="xp-details__body">{children}</div>
    </details>
  )
}

/** Contract terms and fine print, behind a Details fold. */
export function More({ summary, items }: { summary?: string; items: ReactNode[] }) {
  return (
    <Rv className="xp-more">
      <Fold summary={summary ?? 'Details'}>
        <ul className="xp-list">
          {items.map((it, i) => (
            <li key={i}>{it}</li>
          ))}
        </ul>
      </Fold>
    </Rv>
  )
}

/** A sub-heading inside a section, set in from the numbered head. */
export function Sub({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <Rv className="xp-sub">
      <h3 className="xp-h3">{title}</h3>
      {children ? <p className="xp-p">{children}</p> : null}
    </Rv>
  )
}

/** A linked card for the closing section. */
export function LinkCard({ href, title, sub, external }: { href: string; title: string; sub: string; external?: boolean }) {
  return (
    <a className="xp-link" href={href} {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}>
      <span>
        <b>{title}</b>
        <small>{sub}</small>
      </span>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        {external ? (
          <path d="M6 3h7v7M13 3 4 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        ) : (
          <path d="M3 8h10M9 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        )}
      </svg>
    </a>
  )
}
