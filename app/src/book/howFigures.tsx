/**
 * The How it works figures. Each returns `{ wide, narrow }`: a drawing 940 units across for desktop and one 300
 * across for phones, so text keeps its size instead of shrinking. `d` values are reveal delays in ms. Sizes and
 * prices in the figures are illustrative; the page around them states the live terms.
 * Facts: docs/design/synthetic-book-queue.md and SyntheticQueueBookCore (open, _matchQueue, _exit, _liquidate).
 */
import type { ReactNode } from 'react'
import { Badge, Box, Fd, Ln, Pulse, Svg, T, Zone } from '../explainer'

export interface Drawing {
  wide: ReactNode
  narrow: ReactNode
}

/* ---------- 1. What you trade ---------- */
export function positionFigure(): Drawing {
  const title = 'You deposit USDC margin in the book and open a long or short. It fills at the RISEx mid, and its profit and loss follow the RISEx mark.'
  const rows: [string, string][] = [
    ['Margin', '120 USDC, held by the book'],
    ['Position', '0.5 ETH long'],
    ['Profit and loss', 'at the RISEx mark'],
  ]
  const ry = [104, 164, 224]
  const wide = (
    <Svg kind="w" w={940} h={300} title={title}>
      <Zone x={8} y={8} w={200} h={284} t="You" d={0} />
      <Zone x={228} y={8} w={440} h={284} t="Synthetic Book" d={60} />
      <Zone x={688} y={8} w={244} h={284} t="RISEx" d={120} />
      <Box x={32} y={104} w={152} h={52} t="Deposit" s="test USDC" d={140} />
      <Box x={32} y={164} w={152} h={52} t="Open" s="long or short" cls="key" d={200} />
      <Box x={252} y={56} w={392} h={224} t="Your account in the book" top d={160} />
      {rows.map(([t, s], i) => (
        <Box key={t} x={268} y={ry[i]} w={360} h={48} t={t} s={s} cls={i === 1 ? 'row key' : 'row'} d={240 + i * 60} />
      ))}
      <Box x={712} y={84} w={196} h={68} t="Mid price" s="best bid and ask ÷ 2" cls="key" d={260} />
      <Box x={712} y={184} w={196} h={68} t="Mark price" s="RISEx oracle" d={320} />
      <Pulse pts={[[184, 190], [268, 190]]} d={1000} />
      <Ln pts={[[184, 130], [268, 128]]} d={480} />
      <Ln pts={[[184, 190], [268, 188]]} cls="key" d={560} />
      <Ln pts={[[712, 118], [670, 118], [670, 182], [628, 182]]} cls="key" d={660} lbl={[[690, 108, 'fills at', 'middle', 'k']]} />
      <Ln pts={[[712, 218], [670, 218], [670, 248], [628, 248]]} d={760} />
    </Svg>
  )
  const narrow = (
    <Svg kind="n" w={300} h={476} title={title}>
      <Zone x={2} y={2} w={296} h={100} t="You" d={0} />
      <Box x={12} y={42} w={130} h={48} t="Deposit" s="test USDC" d={120} />
      <Box x={158} y={42} w={130} h={48} t="Open" s="long or short" cls="key" d={160} />
      <Zone x={2} y={118} w={296} h={218} t="Synthetic Book" d={60} />
      {rows.map(([t, s], i) => (
        <Box key={t} x={12} y={160 + i * 58} w={276} h={48} t={t} s={s} cls={i === 1 ? 'key' : ''} d={220 + i * 60} />
      ))}
      <Zone x={2} y={352} w={296} h={120} t="RISEx" d={120} />
      <Box x={12} y={392} w={130} h={64} t="Mid price" s="fills at" cls="key" d={300} />
      <Box x={158} y={392} w={130} h={64} t="Mark price" s="P&L follows" d={340} />
      <Ln pts={[[223, 90], [223, 218]]} cls="key" d={500} />
      <Ln pts={[[77, 392], [77, 266]]} cls="key" d={620} />
      <Ln pts={[[223, 392], [223, 324]]} d={700} />
    </Svg>
  )
  return { wide, narrow }
}

/* ---------- 2. Matching and the queue ---------- */
export function queueFigure(): Drawing {
  const title =
    'Longs and shorts match each other at the RISEx mid with no RISEx trade. What is left waits in one queue, and the book rests one order on RISEx for that size. When RISEx fills it, the waiting traders get positions at the order’s price.'
  const longs = ['Long 0.3 ETH', 'Long 0.2 ETH', 'Long 0.4 ETH']
  const shorts = ['Short 0.3 ETH', 'Short 0.2 ETH']
  const ly = [80, 138, 196]
  const wide = (
    <Svg kind="w" w={940} h={392} title={title}>
      <Zone x={8} y={8} w={656} h={376} t="Synthetic Book" d={0} />
      <Zone x={684} y={8} w={248} h={376} t="RISEx" d={60} />
      <Fd d={120}>
        <T x={104} y={68} cls="hd" a="middle">
          Longs
        </T>
        <T x={364} y={68} cls="hd" a="middle">
          Shorts
        </T>
      </Fd>
      <Ln pts={[[234, 60], [234, 256]]} cls="dash" head={false} d={160} lbl={[[234, 274, 'RISEx mid', 'middle', 'k']]} />
      {longs.map((t, i) => (
        <Box key={t} x={24} y={ly[i]} w={160} h={44} t={t} cls={i === 2 ? 'key' : ''} d={200 + i * 60} />
      ))}
      {shorts.map((t, i) => (
        <Box key={t} x={284} y={ly[i]} w={160} h={44} t={t} d={260 + i * 60} />
      ))}
      {shorts.map((t, i) => (
        <Ln key={t} pts={[[184, ly[i] + 22], [284, ly[i] + 22]]} cls="ok" head={false} d={520 + i * 80} />
      ))}
      <Fd d={700}>
        <T x={464} y={100} cls="lbl">
          matched at the mid,
        </T>
        <T x={464} y={116} cls="lbl">
          nothing traded on RISEx
        </T>
      </Fd>
      <Box x={24} y={300} w={420} h={60} t="Queue: 0.4 ETH long waiting" s="oldest first, on one side only" cls="key" d={380} />
      <Ln pts={[[104, 240], [104, 300]]} cls="key" d={760} />
      <Box x={708} y={52} w={200} h={210} t="RISEx order book" s="ETH/USDC" top d={160} />
      <Box x={724} y={168} w={168} h={64} t="One resting buy" s="0.4 ETH at the mid" cls="row key" d={460} />
      <Pulse pts={[[444, 318], [592, 318], [592, 200], [724, 200]]} d={1300} />
      <Ln pts={[[444, 318], [592, 318], [592, 200], [724, 200]]} cls="key" d={880} lbl={[[592, 300, 'same size as the queue', 'middle', 'k']]} />
      <Ln pts={[[808, 232], [808, 344], [444, 344]]} cls="dash" d={1040} lbl={[[626, 368, 'RISEx fills it: positions at the order’s price', 'middle']]} />
    </Svg>
  )
  const nly = [64, 118, 172]
  const narrow = (
    <Svg kind="n" w={300} h={560} title={title}>
      <Zone x={2} y={2} w={296} h={326} t="Synthetic Book" d={0} />
      <Ln pts={[[150, 44], [150, 222]]} cls="dash" head={false} d={120} lbl={[[150, 238, 'RISEx mid', 'middle', 'k']]} />
      {longs.map((t, i) => (
        <Box key={t} x={10} y={nly[i]} w={118} h={42} t={t.replace(' ETH', '')} cls={i === 2 ? 'key' : ''} d={160 + i * 60} />
      ))}
      {shorts.map((t, i) => (
        <Box key={t} x={172} y={nly[i]} w={118} h={42} t={t.replace(' ETH', '')} d={220 + i * 60} />
      ))}
      {shorts.map((t, i) => (
        <Ln key={t} pts={[[128, nly[i] + 21], [172, nly[i] + 21]]} cls="ok" head={false} d={480 + i * 80} />
      ))}
      <Box x={10} y={258} w={280} h={54} t="Queue: 0.4 ETH long" s="waits, oldest first" cls="key" d={340} />
      <Ln pts={[[69, 214], [69, 258]]} cls="key" d={700} />
      <Zone x={2} y={344} w={296} h={212} t="RISEx" d={60} />
      <Box x={10} y={384} w={280} h={88} t="One resting buy" s="0.4 ETH at the mid" s2="sized to the queue" cls="key" d={420} />
      <Pulse pts={[[150, 312], [150, 384]]} d={1200} />
      <Ln pts={[[150, 312], [150, 384]]} cls="key" d={840} />
      <Fd d={1000}>
        <T x={150} y={504} cls="lbl" a="middle">
          When RISEx fills it, the waiting
        </T>
        <T x={150} y={522} cls="lbl" a="middle">
          traders get positions at its price
        </T>
      </Fd>
    </Svg>
  )
  return { wide, narrow }
}

/* ---------- 3. The pool ---------- */
export function poolFigure(): Drawing {
  const title =
    'Traders’ margin and the liquidity pool sit together in the book’s own RISEx account, whose position the book keeps equal to the traders’ net. The pool earns the fees and pays funding and any loss past a trader’s margin.'
  const rows: [string, string, string][] = [
    ['Traders’ margin', 'each trader’s own balance', 'row'],
    ['Liquidity pool', 'shares priced at pool value', 'row key'],
    ['RISEx position', 'equal to traders’ net', 'row'],
  ]
  const wide = (
    <Svg kind="w" w={940} h={320} title={title}>
      <Box x={24} y={84} w={184} h={56} t="Traders" s="deposit margin" d={80} />
      <Box x={24} y={184} w={184} h={56} t="Liquidity providers" s="add USDC" cls="key" d={140} />
      <Zone x={252} y={8} w={388} h={304} t="The book’s RISEx account" d={0} />
      {rows.map(([t, s, c], i) => (
        <Box key={t} x={276} y={60 + i * 80} w={340} h={60} t={t} s={s} cls={c} d={200 + i * 60} />
      ))}
      <Box x={684} y={48} w={232} h={104} t="The pool earns" s="0.05% of every fill" s2="a share of each winning close" cls="note" d={420} />
      <Box x={684} y={172} w={232} h={104} t="The pool pays" s="funding on the RISEx position" s2="losses past a trader’s margin" cls="bad" d={480} />
      <Ln pts={[[208, 112], [276, 90]]} d={560} />
      <Ln pts={[[208, 212], [276, 170]]} cls="key" d={620} />
      <Pulse pts={[[208, 212], [276, 170]]} d={1200} />
      <Ln pts={[[616, 170], [650, 170], [650, 100], [684, 100]]} cls="ok" d={760} />
      <Ln pts={[[616, 170], [650, 170], [650, 224], [684, 224]]} cls="bad" d={840} />
    </Svg>
  )
  const narrow = (
    <Svg kind="n" w={300} h={566} title={title}>
      <Box x={10} y={8} w={134} h={52} t="Traders" s="margin" d={80} />
      <Box x={156} y={8} w={134} h={52} t="Providers" s="add USDC" cls="key" d={140} />
      <Zone x={2} y={80} w={296} h={250} t="The book’s RISEx account" d={0} />
      {rows.map(([t, s, c], i) => (
        <Box key={t} x={12} y={120 + i * 68} w={276} h={56} t={t} s={s} cls={c.replace('row', '').trim()} d={200 + i * 60} />
      ))}
      <Ln pts={[[77, 60], [77, 120]]} d={520} />
      <Ln pts={[[223, 60], [223, 188]]} cls="key" d={580} />
      <Box x={10} y={350} w={280} h={96} t="The pool earns" s="0.05% of every fill" s2="a share of each winning close" cls="note" d={420} />
      <Box x={10} y={462} w={280} h={96} t="The pool pays" s="funding on the RISEx position" s2="losses past a trader’s margin" cls="bad" d={480} />
    </Svg>
  )
  return { wide, narrow }
}

/* ---------- 4. Liquidation ---------- */
export function liquidationFigure(): Drawing {
  const title =
    'When a position’s equity falls below the maintenance line, anyone may liquidate it. Waiting traders on the other side take what they can, the rest is closed by an immediate RISEx order, the caller gets a reward from what is left, and the trader keeps the remainder. A shortfall falls on the pool.'
  const steps: [string, string][] = [
    ['Anyone calls liquidate', 'not the trader themself'],
    ['Waiting traders take it first', 'at the RISEx mid'],
    ['The rest closes on RISEx', 'immediate order, near the mark'],
    ['Reward, fee, remainder', 'caller first; you keep what is left'],
  ]
  const curve: [number, number][] = [
    [40, 96],
    [110, 116],
    [170, 104],
    [240, 160],
    [300, 150],
    [360, 214],
    [400, 236],
  ]
  const wide = (
    <Svg kind="w" w={940} h={316} title={title}>
      <Zone x={8} y={8} w={420} h={300} t="Your equity" d={0} />
      <Ln pts={[[32, 214], [408, 214]]} cls="dash" head={false} d={120} lbl={[[40, 236, 'maintenance line', 'start', 'k']]} />
      <Ln pts={curve} cls="key" head={false} r={30} d={240} />
      <Badge x={352} y={210} n="1" cls="key" d={900} />
      <Fd d={300}>
        <T x={40} y={86} cls="lbl">
          entry
        </T>
      </Fd>
      <Ln pts={[[452, 158], [500, 158]]} cls="key" d={980} />
      {steps.map(([t, s], i) => (
        <g key={t}>
          <Box x={512} y={20 + i * 70} w={404} h={56} t={t} s={s} align="start" cls={i === 0 ? 'key' : ''} d={400 + i * 90} />
          <Badge x={892} y={48 + i * 70} n={String(i + 1)} cls={i === 0 ? 'key' : undefined} d={460 + i * 90} />
        </g>
      ))}
      <Fd d={1100}>
        <T x={40} y={284} cls="lbl bad">
          A loss past the margin is the pool’s.
        </T>
      </Fd>
    </Svg>
  )
  const ncurve: [number, number][] = [
    [20, 74],
    [80, 92],
    [130, 82],
    [190, 128],
    [240, 162],
    [276, 178],
  ]
  const narrow = (
    <Svg kind="n" w={300} h={520} title={title}>
      <Zone x={2} y={2} w={296} h={220} t="Your equity" d={0} />
      <Ln pts={[[14, 160], [286, 160]]} cls="dash" head={false} d={120} lbl={[[18, 182, 'maintenance line', 'start', 'k']]} />
      <Ln pts={ncurve} cls="key" head={false} r={24} d={240} />
      <Badge x={232} y={158} n="1" cls="key" d={900} />
      {steps.map(([t, s], i) => (
        <Box key={t} x={10} y={238 + i * 66} w={280} h={56} t={t} s={s} align="start" cls={i === 0 ? 'key' : ''} d={400 + i * 90} />
      ))}
    </Svg>
  )
  return { wide, narrow }
}
