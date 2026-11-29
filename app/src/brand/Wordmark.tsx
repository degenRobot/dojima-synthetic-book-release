import { brand } from '../config/links'

/** A home link for the current app, below the shared Labs navigation. */
export function Wordmark({ surface, href }: { surface: string; href: string }) {
  return (
    <a className="wordmark" href={href} aria-label={`${brand.name}: ${surface}`}>
      <span className="wordmark-seal" aria-hidden="true" />
      <span className="wordmark-word" aria-hidden="true">
        {surface}
      </span>
    </a>
  )
}
