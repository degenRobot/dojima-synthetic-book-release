import { brand, links } from '../config/links'

/**
 * The brand lockup: a small vermilion seal, "Dojima" in sans, then the product name in italic serif.
 */
export function Wordmark({ surface, href = links.site }: { surface?: string; href?: string }) {
  return (
    <a className="wordmark" href={href} aria-label={surface ? `${brand.name}: ${surface}` : `${brand.name} home`}>
      <span className="wordmark-seal" aria-hidden="true" />
      <span className="wordmark-word" aria-hidden="true">
        Dojima
      </span>
      {surface && (
        <span className="surface-tag" aria-hidden="true">
          {surface}
        </span>
      )}
    </a>
  )
}
