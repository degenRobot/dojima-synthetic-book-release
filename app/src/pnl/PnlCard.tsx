import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { fmtUsd } from '../lib/format'
import {
  CARD_SIZES,
  cardDescription,
  cardPalette,
  cardTitle,
  drawCard,
  multiple,
  priceText,
  signedPercent,
  signedUsd,
  type CardModel,
  type CardSize,
} from './pnlCardDraw'
import './pnl-card.css'

function subscribeMode(notify: () => void) {
  const attribute = new MutationObserver(notify)
  attribute.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] })
  const media = matchMedia('(prefers-color-scheme: dark)')
  media.addEventListener('change', notify)
  return () => {
    attribute.disconnect()
    media.removeEventListener('change', notify)
  }
}
const surfaceToken = () => getComputedStyle(document.documentElement).getPropertyValue('--surface')

const toBlob = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The image could not be made.'))), 'image/png'),
  )

function Figure({ label, value, definition }: { label: string; value: ReactNode; definition: string }) {
  return (
    <div title={definition}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  )
}

/** The card, its sharing controls and the working behind each number. Everything happens in the browser. */
/** `extra` is an action shown beside Close (focus mode's Trade again). */
export function PnlCard({ model, onClose, extra }: { model: CardModel; onClose: () => void; extra?: React.ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState<CardSize>('wide')
  const [fontsReady, setFontsReady] = useState(0)
  const [status, setStatus] = useState('')
  const mode = useSyncExternalStore(subscribeMode, surfaceToken)
  const { summary } = model
  const shareFile = `dojima-${model.asset.toLowerCase()}-${model.side}-${new Date(model.closedAt * 1000).toISOString().slice(0, 10)}.png`
  const canShareFiles =
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [new File([], shareFile, { type: 'image/png' })] })

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal()
  }, [])
  // Canvas text uses a web font only once it has loaded, so the card is drawn again when it has.
  useEffect(() => {
    let live = true
    const { sans, mono } = cardPalette()
    Promise.allSettled([document.fonts.load(`700 40px ${sans}`), document.fonts.load(`20px ${mono}`)]).then(() => {
      if (live) setFontsReady((n) => n + 1)
    })
    return () => {
      live = false
    }
  }, [])
  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (context) drawCard(context, model, size, cardPalette())
  }, [model, size, mode, fontsReady])

  async function act(run: (blob: Blob) => Promise<string>) {
    setStatus('')
    try {
      setStatus(await run(await toBlob(canvas.current!)))
    } catch (e) {
      // Closing the system share sheet rejects with AbortError; nothing went wrong.
      if ((e as Error).name !== 'AbortError') setStatus((e as Error).message || 'That did not work.')
    }
  }
  const download = () =>
    act(async (blob) => {
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = shareFile
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      return 'Image saved.'
    })
  const copy = () =>
    act(async (blob) => {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      return 'Image copied.'
    })
  const share = () =>
    act(async (blob) => {
      await navigator.share({
        title: `${cardTitle(model)} on Dojima`,
        files: [new File([blob], shareFile, { type: 'image/png' })],
      })
      return 'Shared.'
    })

  return (
    <dialog ref={dialog} className="pnl-dialog" aria-label={`P&L card: ${cardTitle(model)}`} onClose={onClose}>
      <div className="pnl-head">
        <h2>{model.variant?.open ? 'Open position' : 'Position closed'}</h2>
        <span className="pnl-head-actions">
          {extra}
          <button className="btn btn-ghost" onClick={onClose}>
            Close
          </button>
        </span>
      </div>
      <canvas
        ref={canvas}
        className="pnl-canvas"
        width={CARD_SIZES[size].width}
        height={CARD_SIZES[size].height}
        role="img"
        aria-label={cardDescription(model)}
      />
      <div className="pnl-actions">
        <div className="switcher" role="group" aria-label="Image size">
          {(Object.keys(CARD_SIZES) as CardSize[]).map((key) => (
            <button key={key} aria-pressed={size === key} onClick={() => setSize(key)}>
              {CARD_SIZES[key].label}
            </button>
          ))}
        </div>
        <button className="btn btn-ghost" onClick={download}>
          Download PNG
        </button>
        {'ClipboardItem' in window && (
          <button className="btn btn-ghost" onClick={copy}>
            Copy image
          </button>
        )}
        {canShareFiles && (
          <button className="btn btn-ghost" onClick={share}>
            Share
          </button>
        )}
        <span className="fine" role="status">
          {status}
        </span>
      </div>
      {model.variant ? (
        <>
          <dl className="pnl-figures">
            {model.variant.figures.map(([label, value, definition]) => (
              <Figure key={label} label={label} value={value} definition={definition} />
            ))}
          </dl>
          <details className="pnl-notes">
            <summary>How these numbers are worked out</summary>
            <ul>
              {model.variant.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </details>
        </>
      ) : (
        <>
          <dl className="pnl-figures">
            <Figure
              label="Return on own capital"
              value={summary.returnOnCapital === undefined ? '—' : signedPercent(summary.returnOnCapital)}
              definition="Net P&L divided by own capital at entry."
            />
            <Figure
              label="Net P&L"
              value={`${signedUsd(summary.net)} USDC.e`}
              definition={`Gross ${signedUsd(summary.gross)} before fees, interest and funding.`}
            />
            <Figure
              label="Gross P&L"
              value={`${signedUsd(summary.gross)} USDC.e`}
              definition="Size-weighted exit minus size-weighted entry, times the size closed."
            />
            <Figure
              label="Own capital at entry"
              value={fmtUsd(summary.ownCapital)}
              definition="Margin plus weighted pledges minus debt, in the block before the opening fill."
            />
            <Figure
              label="Leverage on own capital"
              value={summary.leverage === undefined ? '—' : multiple(summary.leverage)}
              definition="Entry notional divided by own capital at entry. This is the headline figure."
            />
            <Figure
              label="Venue leverage"
              value={summary.venueLeverage === undefined ? '—' : multiple(summary.venueLeverage)}
              definition="Entry notional divided by RISEx margin at entry, which is what the venue sees."
            />
            <Figure
              label="Credit multiple"
              value={summary.creditMultiple === undefined ? '—' : multiple(summary.creditMultiple)}
              definition="RISEx margin divided by own capital at entry: 2× when 100 own sits with 100 drawn."
            />
            <Figure
              label="Entry · exit"
              value={`${priceText(model.entryPrice, model.priceDecimals)} · ${priceText(model.exitPrice, model.priceDecimals)}`}
              definition="Size-weighted average of the fills that built and of the fills that closed the position."
            />
            <Figure
              label="Fees"
              value={fmtUsd(summary.fees, 4)}
              definition={`Builder ${fmtUsd(summary.builderFee, 4)} and venue ${fmtUsd(summary.venueFee, 4)}, as charged on the fills.`}
            />
            <Figure
              label="Interest"
              value={summary.interest === undefined ? 'Not read' : fmtUsd(summary.interest, 4)}
              definition="Scaled debt times the move in the pool's borrow index across the hold."
            />
            <Figure
              label="Funding"
              value={
                summary.funding === undefined
                  ? 'Not read'
                  : summary.funding < 0
                    ? `${fmtUsd(-summary.funding, 4)} received`
                    : fmtUsd(summary.funding, 4)
              }
              definition="RISEx funding across the hold, from the venue's payment history. Paid unless marked received."
            />
          </dl>
          <details className="pnl-notes">
            <summary>How these numbers are worked out</summary>
            <ul>
              <li>
                <strong>Leverage on own capital</strong> is entry notional (largest size held × average entry) over own
                capital at entry. 100× on own capital is 50× at the venue with a 2× credit multiple.
              </li>
              <li>
                <strong>Own capital</strong> is RISEx margin plus weighted pledges minus debt, in the block before the
                opening fill. Capital added during the hold does not change it.
              </li>
              <li>
                <strong>Entry and exit</strong> are size-weighted across every fill that added to and reduced the
                position. Time held runs from the first opening fill to the flattening fill.
              </li>
              <li>
                <strong>Fees</strong> are what the fills charged. The builder share sits inside that total, not on top of
                it, and is worked out from its rate because the venue reports one fee per fill.
              </li>
              <li>
                <strong>Interest</strong> comes from the pool's borrow index at entry and exit, split at any draw or
                repayment. <strong>Funding</strong> comes from the venue's payment history. An item marked “Not read”
                could not be fetched and is not in the net figure.
              </li>
              <li>
                The line shows trade prices from the venue's candles. The image is made in this browser and nothing is
                uploaded.
              </li>
            </ul>
          </details>
        </>
      )}
    </dialog>
  )
}
