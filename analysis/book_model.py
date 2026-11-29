"""Synthetic Book stress calculations. Historical scenario assumptions, 15 November 2026."""

import math

BPS = 10_000


def _nonnegative(**values):
    if any(not math.isfinite(v) or v < 0 for v in values.values()):
        raise ValueError("amounts and adverse shocks must be finite and nonnegative")


def _side(side):
    if side not in ("long", "short"):
        raise ValueError("side must be long or short")
    return 1 if side == "long" else -1


def mark_ratio(adverse_move, side):
    """Mark / entry for a given adverse move measured relative to entry."""
    sign = _side(side)
    _nonnegative(adverse_move=adverse_move)
    value = 1 - sign * adverse_move
    if value <= 0:
        raise ValueError("long adverse move must be below 100%")
    return value


def synthetic_trigger_move(leverage=20, maintenance_bps=250, side="long"):
    """Exact single-position trigger: equity < current-mark notional * maintenance.

    Equality is the boundary; the contract only liquidates strictly below it.
    SyntheticQueueBookCore.liquidate, not RISEx's tiered venue maintenance model.
    """
    sign = _side(side)
    if not math.isfinite(leverage) or leverage <= 0:
        raise ValueError("leverage must be positive")
    if not 0 < maintenance_bps / BPS < 1 / leverage:
        raise ValueError("maintenance must be below initial margin")
    mm = maintenance_bps / BPS
    return (1 / leverage - mm) / (1 - sign * mm)


def synthetic_close(entry_notional=10_000, leverage=20, maintenance_bps=250,
                    delay_move_bps=0, execution_cost_bps=50, reward_bps=50, side="long"):
    """Full executable liquidation after trigger; slippage/fee cost is all-in.

    SyntheticQueueBookCore._applyFill: negative trader collateral becomes BadDebt.
    liquidate: reward is capped to the trader's remaining nonnegative collateral,
    so it cannot itself increase shortfall. No live slippage-limit fill guarantee.
    """
    _nonnegative(entry_notional=entry_notional, delay_move_bps=delay_move_bps,
                 execution_cost_bps=execution_cost_bps, reward_bps=reward_bps)
    if entry_notional <= 0 or execution_cost_bps >= BPS:
        raise ValueError("positive notional and execution cost below 100% required")
    sign = _side(side)
    trigger = synthetic_trigger_move(leverage, maintenance_bps, side)
    ratio = mark_ratio(trigger, side) * mark_ratio(delay_move_bps / BPS, side)
    margin = entry_notional / leverage
    notional = entry_notional * ratio
    equity = margin + sign * entry_notional * (ratio - 1)
    cost = notional * execution_cost_bps / BPS
    after = equity - cost
    quote = notional - sign * cost
    reward = min(max(0, after), quote * reward_bps / BPS)
    return dict(trigger_move_bps=trigger * BPS, initial_margin=margin,
                close_notional=notional, equity_before_execution=equity,
                execution_cost=cost, effective_close_quote=quote, liquidator_reward=reward,
                trader_residual=max(0, after) - reward, lp_shortfall=max(0, -after))


def stale_fill(entry_notional=10_000, leverage=20, maintenance_bps=250,
               adverse_move_bps=100, side="long"):
    """A waiting order fills at its old price after an adverse mark move.

    Queue admission is not repeated at settlement (_sync/_applyFill). This isolates
    fill health, not the probability an order fills, router behaviour, or funding.
    """
    synthetic_trigger_move(leverage, maintenance_bps, side)  # validate
    _nonnegative(entry_notional=entry_notional, adverse_move_bps=adverse_move_bps)
    ratio = mark_ratio(adverse_move_bps / BPS, side)
    equity = entry_notional / leverage - entry_notional * adverse_move_bps / BPS
    required = entry_notional * ratio * maintenance_bps / BPS
    return dict(equity=equity, maintenance_required=required,
                maintenance_headroom=equity - required,
                liquidatable=equity < required, negative_equity=max(0, -equity))


def funding_budget(net_notional=100_000, hourly_funding_bps=1, hours=24, win_fee_bps=200):
    """Constant net exposure, signed paid funding, and gross winning-PnL hurdle.

    Funding paid = N_net * rate_per_hour * hours. Positive means pool pays;
    negative means pool receives. A 2% profit fee is 200 bp OF WINNING PROFIT,
    not 200 bp of volume. No return or fee-income forecast is made.
    """
    _nonnegative(net_notional=net_notional, hours=hours, win_fee_bps=win_fee_bps)
    if not math.isfinite(hourly_funding_bps) or not 0 < win_fee_bps <= BPS:
        raise ValueError("finite funding and a positive profit fee required")
    paid = net_notional * hourly_funding_bps / BPS * hours
    return dict(funding_paid=paid, gross_winning_profit_needed=max(0, paid) / (win_fee_bps / BPS))


def params_admissible(leverage, maintenance_bps, mid_mark_gate_bps):
    """Partial constructor constraint: excludes size/venue settings and rounding.

    Integer division mirrors Solidity BPS / maxLeverage for integer leverage.
    A gate below this bound is necessary, not proof of safe fill or operation.
    """
    if not isinstance(leverage, int) or leverage <= 0:
        return False
    return (0 < maintenance_bps < BPS // leverage
            and 0 <= mid_mark_gate_bps < BPS // leverage - maintenance_bps)
