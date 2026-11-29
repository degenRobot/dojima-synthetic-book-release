// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {BookQueueLib} from "./BookQueueLib.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPerpsManager} from "../core/interfaces/IPerpsManager.sol";
import {ICollateralManager} from "../core/interfaces/ICollateralManager.sol";
import {IRISExOracle} from "../core/interfaces/IRISExOracle.sol";

interface IRISExBook {
    /// @return The best price on `side` (0 = bids, 1 = asks) in units of `stepPrice`; 0 when that side is empty
    function getBestPrice(address protocol, uint16 marketId, uint8 side, uint64 stepPrice)
        external
        view
        returns (uint256);
}

interface IRISExBookRegistry {
    function getOrdersManager() external view returns (address);
}

/// @title SyntheticQueueBookCore (experiment 2, queue design, RISE testnet)
/// @notice A one-market synthetic perps book in which the pool never holds a position.
///         A trader's order first matches traders waiting on the other side, at RISEx's mid. Whatever is left
///         joins a queue. The queue is only ever on one side and is mirrored by one resting, post-only order on
///         RISEx at the mid, sized to the whole queue. A queued trader gets a position when a trader on the other
///         side arrives or when RISEx fills the resting order, at the resting order's price.
///         The traders' net position therefore always equals the contract's RISEx position.
///         Design: docs/design/synthetic-book-queue.md. One contract is one market and one pool, with its own
///         RISEx account. How its orders reach RISEx is left to the two concrete books: `SyntheticQueueBook`
///         holds RISEx's order role (AccessManager role 14) and places them itself; `SyntheticQueueBookRouted`
///         has no role and sends them through a `SyntheticQueueBook` acting as its router.
/// @dev    Amounts are 18-decimal USD or 18-decimal ETH; USDC has 6 decimals.
///         RISEx deletes an order once it is filled or cancelled and reuses its id, so fills are read from the
///         change in the contract's RISEx position, never from the order. Every state-changing entry point
///         settles those fills first (`_sync`).
///         Not handled: RISEx liquidating or deleveraging this account. A position change the queue cannot
///         explain is left with the pool and reported with `VenueMismatch`.
///         Known risks, all the pool's: a resting order fills at its own price however far the market has moved
///         since it was placed, and margin is checked when an order is queued, not when it fills, so the keeper
///         must keep the order current (`tendOrder`), and `setRestingTtl` makes RISEx expire the order as a
///         backstop for a keeper that has stopped; traders are not charged the funding the RISEx position
///         pays; a trader past bankruptcy counts at negative equity in `poolValue` until liquidated; a position
///         under RISEx's minimum order size can only leave through the queue.
abstract contract SyntheticQueueBookCore is Initializable, OwnableUpgradeable, ReentrancyGuardUpgradeable {
    using SafeERC20 for IERC20;

    // ============ Constants and immutables ============

    uint256 internal constant WAD = 1e18;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant USDC_TO_WAD = 1e12;
    uint256 internal constant TTL_UNIT = 300; // RISEx's order-expiry unit, seconds
    uint16 public constant MAX_TRADE_FEE_BPS = 100; // 1% of order value

    IPerpsManager public immutable perps;
    ICollateralManager public immutable collateralManager;
    IRISExOracle public immutable oracle;
    IERC20 public immutable usdc;
    uint16 public immutable marketId;

    // ============ Types ============

    struct Params {
        uint256 maxLongOI; // ETH: cap on longs, open and queued
        uint256 maxShortOI; // ETH: cap on shorts, open and queued
        uint16 maxLeverage; // initial margin is notional / maxLeverage
        uint16 maintenanceBps; // liquidatable below this share of notional
        uint16 winFeeBps; // share of realised profit kept by the pool
        uint16 liquidationRewardBps; // of notional, to the liquidator from what the trader has left
        uint16 maxMidMarkBps; // orders refused while |mid - mark| / mark exceeds this
        uint16 marketSlippageBps; // limit of a market close or liquidation order, from mark
        uint16 poolCoverBps; // pool value must stay at least this share of the larger side's notional
        bool opensPaused;
    }

    struct Position {
        int256 size; // ETH, signed: long > 0
        uint256 entryPrice; // USD per ETH
        uint256 collateral; // USD
    }

    struct MarketSpec {
        uint64 stepSize;
        uint64 stepPrice;
        uint32 minOrderStep;
    }

    enum Source {
        Queue, // matched with a waiting trader at mid
        Resting, // the resting order filled on RISEx
        Market // an immediate RISEx order (market close or liquidation)
    }

    /// @custom:storage-location erc7201:dojima.storage.SyntheticQueueBook
    struct BookStorage {
        Params params;
        MarketSpec market;
        mapping(address => Position) positions;
        mapping(address => uint256) shares;
        uint256 totalShares;
        uint256 totalCollateral;
        int256 netSize; // sum of trader sizes
        int256 sumEntryNotional; // sum of size * entryPrice / 1e18, signed
        uint256 longOI;
        uint256 shortOI;
        // queue
        BookQueueLib.Entry[] queue;
        uint256 head; // first entry that may still be waiting
        mapping(address => uint256) pending; // queue index + 1 of the trader's waiting order
        int8 queueSide; // +1 longs waiting, -1 shorts waiting, 0 empty
        uint256 queueTotal; // ETH waiting
        // RISEx mirror
        int256 venueSynced; // the RISEx position at the last settlement
        uint24 restingTick; // price of the resting order, in ticks
        uint16 restingTtlUnits; // life of the resting order in RISEx's 5-minute units; 0 = until cancelled
        uint40 restingExpiry; // when RISEx stops filling the resting order; 0 = never or no order
        // fees
        uint16 tradeFeeBps; // share of every fill's value (size x price) the trader pays to the pool
        address liquidating; // the trader being liquidated right now: their fee is taken after the reward
    }

    // keccak256(abi.encode(uint256(keccak256("dojima.storage.SyntheticQueueBook")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0x56bdd3f76db7008748b079d35cc5de3dfaef75720f5a8bcac183fe47280b8b00;

    // ============ Events ============

    event ParamsSet(Params params);
    event LiquidityAdded(address indexed lp, uint256 amount, uint256 shares);
    event LiquidityRemoved(address indexed lp, uint256 amount, uint256 shares);
    event MarginDeposited(address indexed trader, uint256 amount);
    event MarginWithdrawn(address indexed trader, uint256 amount);
    event Queued(address indexed trader, int256 size);
    event QueueCancelled(address indexed trader, int256 size);
    event Filled(
        address indexed trader,
        int256 sizeDelta,
        uint256 price,
        int256 newSize,
        int256 realizedPnl,
        uint256 fee,
        Source source
    );
    event RestingPlaced(bool buy, uint256 size, uint24 tick);
    event RestingTtlSet(uint16 units);
    event TradeFeeSet(uint16 bps);
    event RestingSkipped(uint256 queueTotal);
    event Liquidated(address indexed trader, address indexed liquidator, int256 size, int256 equity, uint256 reward);
    event LiquidationQueued(address indexed trader, address indexed liquidator, int256 size);
    event BadDebt(address indexed trader, uint256 amount);
    event VenueMismatch(int256 expected, int256 actual);
    event Flattened(int256 gap, int256 venueSize);

    // ============ Errors ============

    error ZeroAmount();
    error BadSize();
    error FlipNotAllowed();
    error OpensPaused();
    error NoBook();
    error PriceGate(uint256 mid, uint256 mark);
    error Slippage(uint256 price, uint256 worstPrice);
    error OICap();
    error InsufficientMargin();
    error InsufficientCollateral();
    error PoolCover();
    error PoolInsolvent();
    error NotLiquidatable();
    error MustLiquidate();
    error SelfLiquidation();
    error OrderPending();
    error NothingQueued();
    error NothingFilled();
    error CloseExceedsEquity(uint256 shortfall);
    error BadParams();
    error GasTooLow();

    // ============ Construction ============

    constructor(address perps_, address collateralManager_, address oracle_, address usdc_, uint16 marketId_) {
        perps = IPerpsManager(perps_);
        collateralManager = ICollateralManager(collateralManager_);
        oracle = IRISExOracle(oracle_);
        usdc = IERC20(usdc_);
        marketId = marketId_;
        _disableInitializers();
    }

    function initialize(address owner_, Params calldata params_) external initializer {
        __Ownable_init();
        __ReentrancyGuard_init();
        _transferOwnership(owner_);
        _setParams(params_);
    }

    // ============ Admin ============

    function setParams(Params calldata params_) external onlyOwner {
        _setParams(params_);
    }

    /// @notice Sets how long the resting order lives on RISEx, in 5-minute units; 0 leaves it until cancelled.
    ///         RISEx expires orders on fixed 5-minute clock boundaries: an order with `units` set stops filling at
    ///         the `units`-th boundary after it is placed, so it lives between `units - 1` and `units` times five
    ///         minutes. With nobody calling `tendOrder()`, that is the longest a stale order can still fill.
    /// @dev Takes effect from the next order placed. An expired order stays listed on RISEx until something
    ///      touches it, so `restingExpiresAt()` is what tells a keeper to place a fresh one.
    function setRestingTtl(uint16 units) external onlyOwner {
        if (units > 288) revert BadParams(); // a day
        _s().restingTtlUnits = units;
        emit RestingTtlSet(units);
    }

    /// @notice Sets the fee on order size: `bps` of the value of every fill (size x fill price), opening or
    ///         closing, taken from the trader's margin and kept by the pool. 0 turns it off.
    /// @dev An opening trader needs the fee on top of initial margin (see `_requireMargin`). On a close or a
    ///      liquidation the fee is taken only from what the trader has left, so it never adds to a bad debt; on
    ///      a liquidation the liquidator's reward comes first. Orders already waiting were margined at the old
    ///      fee, so raise it while the queue is empty.
    function setTradeFee(uint16 bps) external onlyOwner {
        if (bps > MAX_TRADE_FEE_BPS) revert BadParams();
        _s().tradeFeeBps = bps;
        emit TradeFeeSet(bps);
    }

    function _setParams(Params calldata p) internal {
        if (p.maxLeverage == 0 || p.maintenanceBps == 0 || p.maintenanceBps >= BPS / p.maxLeverage) revert BadParams();
        if (p.marketSlippageBps == 0 || p.marketSlippageBps > 500 || p.winFeeBps > 2_000) revert BadParams();
        // A queue match happens at a mid up to `maxMidMarkBps` from mark, and only the arriving trader's margin is
        // checked. The gate must stay inside the gap between initial and maintenance margin, or a match alone
        // could leave a waiting trader liquidatable.
        if (p.maxMidMarkBps >= BPS / p.maxLeverage - p.maintenanceBps) revert BadParams();
        IPerpsManager.PerpsMarketConfig memory c = perps.getMarketConfig(marketId);
        BookStorage storage $ = _s();
        $.market = MarketSpec(c.stepSize, c.stepPrice, c.minOrderStep);
        $.params = p;
        emit ParamsSet(p);
    }

    // ============ Liquidity ============

    /// @notice Adds `amount` USDC (6 decimals) to the pool for shares priced at the current pool value
    function addLiquidity(uint256 amount) external nonReentrant returns (uint256 minted) {
        if (amount == 0) revert ZeroAmount();
        _sync();
        BookStorage storage $ = _s();
        uint256 wad = amount * USDC_TO_WAD;
        if ($.totalShares == 0) {
            minted = wad;
        } else {
            int256 value = poolValue();
            if (value <= 0) revert PoolInsolvent();
            minted = wad * $.totalShares / uint256(value);
        }
        if (minted == 0) revert ZeroAmount();
        _pull(amount);
        $.shares[msg.sender] += minted;
        $.totalShares += minted;
        emit LiquidityAdded(msg.sender, amount, minted);
    }

    /// @notice Burns `shareAmount` for USDC at the current pool value, while the pool still covers open interest
    function removeLiquidity(uint256 shareAmount) external nonReentrant returns (uint256 amount) {
        _sync();
        BookStorage storage $ = _s();
        if (shareAmount == 0 || shareAmount > $.shares[msg.sender]) revert ZeroAmount();
        int256 value = poolValue();
        if (value <= 0) revert PoolInsolvent();
        uint256 wad = shareAmount * uint256(value) / $.totalShares;
        amount = wad / USDC_TO_WAD;
        if (amount == 0) revert ZeroAmount();
        $.shares[msg.sender] -= shareAmount;
        $.totalShares -= shareAmount;
        if (uint256(value) - amount * USDC_TO_WAD < _requiredCover(_mark())) revert PoolCover();
        collateralManager.withdraw(msg.sender, address(usdc), amount);
        emit LiquidityRemoved(msg.sender, amount, shareAmount);
    }

    // ============ Trader margin ============

    function depositMargin(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        BookStorage storage $ = _s();
        _pull(amount);
        uint256 wad = amount * USDC_TO_WAD;
        $.positions[msg.sender].collateral += wad;
        $.totalCollateral += wad;
        emit MarginDeposited(msg.sender, amount);
    }

    /// @notice Withdraws margin while the trader still covers their position and anything they have queued to open
    function withdrawMargin(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _sync();
        BookStorage storage $ = _s();
        Position storage p = $.positions[msg.sender];
        uint256 wad = amount * USDC_TO_WAD;
        if (wad > p.collateral) revert InsufficientCollateral();
        p.collateral -= wad;
        $.totalCollateral -= wad;
        _requireMargin(msg.sender, _mark());
        collateralManager.withdraw(msg.sender, address(usdc), amount);
        emit MarginWithdrawn(msg.sender, amount);
    }

    // ============ Trading ============

    /// @notice Opens or adds to a position of `size` ETH. Matches traders waiting on the other side at RISEx's mid;
    ///         what is left waits in the queue behind the resting order.
    function open(bool long, uint256 size) external nonReentrant {
        _order(msg.sender, long ? int256(size) : -int256(size), false);
    }

    /// @notice Closes `size` ETH of the caller's position through the queue: no slippage, but it may wait
    function close(uint256 size) external nonReentrant {
        _sync(); // a fill RISEx made a moment ago may be the position being closed
        int256 held = _s().positions[msg.sender].size;
        if (held == 0) revert BadSize();
        _order(msg.sender, held > 0 ? -int256(size) : int256(size), true);
    }

    /// @notice Closes `size` ETH now: matches waiting traders at mid, then sells the rest on RISEx at once.
    ///         The caller takes the RISEx fill price, fees included. Whatever RISEx does not fill stays open.
    /// @param worstPrice Lowest average price accepted when closing a long, highest when closing a short
    /// @dev Reverts rather than leave the caller owing more than their margin.
    function closeAtMarket(uint256 size, uint256 worstPrice) external nonReentrant {
        _sync();
        _cancelResting(false);
        _dropPending(msg.sender);
        BookStorage storage $ = _s();
        int256 held = $.positions[msg.sender].size;
        if (size == 0 || size % $.market.stepSize != 0 || size > _abs(held)) revert BadSize();
        (uint256 closed, uint256 quote, uint256 shortfall) =
            _exit(msg.sender, held > 0 ? -int256(size) : int256(size), true);
        if (closed == 0) revert NothingFilled();
        if (shortfall != 0) revert CloseExceedsEquity(shortfall);
        uint256 price = quote * WAD / closed;
        if (held > 0 ? price < worstPrice : price > worstPrice) revert Slippage(price, worstPrice);
        _placeResting(false);
    }

    /// @notice Removes whatever part of the caller's order is still waiting
    function cancelQueued() external nonReentrant {
        _sync();
        BookStorage storage $ = _s();
        if ($.pending[msg.sender] == 0) revert NothingQueued();
        // a close queued by a liquidation stays until the trader is back above maintenance
        if (_belowMaintenance($.positions[msg.sender], _mark())) revert MustLiquidate();
        _cancelResting(false);
        _dropPending(msg.sender);
        _placeResting(false);
    }

    /// @notice Settles fills, then cancels the resting order and places it again at the current mid. Anyone may call.
    function tendOrder() external nonReentrant {
        _sync();
        _cancelResting(true);
        _placeResting(true);
    }

    /// @notice Brings the RISEx position back to the traders' net after RISEx moved it without the queue: a fill on
    ///         an order nobody was waiting behind any more, or RISEx liquidating or deleveraging this account.
    ///         The gain or loss on the stray position is the pool's. Owner only.
    function flattenToNet() external onlyOwner nonReentrant {
        _sync();
        _cancelResting(true);
        int256 gap = _s().netSize - venueSize();
        if (gap != 0) _marketOrder(gap > 0, _abs(gap), _mark());
        emit Flattened(gap, venueSize());
        _placeResting(false);
    }

    /// @notice Closes `trader`'s position once their equity is below maintenance. Anyone may call.
    ///         Waiting traders are matched first at mid; the rest is sold on RISEx at once. The slippage comes
    ///         out of the trader's margin and, past that, the pool. The caller is credited a reward from what is
    ///         left. RISEx may fill only part; the rest can be liquidated again.
    function liquidate(address trader) external nonReentrant returns (uint256) {
        return _liquidate(trader, false);
    }

    /// @notice The other way to liquidate: no RISEx market order. Waiting traders on the other side are matched
    ///         at mid as in `liquidate`; what is left goes to the front of the queue, ahead of every waiting
    ///         order, and leaves through the resting order or the next trader on the other side. Nothing walks
    ///         the RISEx book, but the position stays open, and can lose more, until it fills. `liquidate` can
    ///         finish it at any time, and the trader cannot cancel it while they are below maintenance.
    /// @dev The reward is paid on the matched part only. The part that waits pays the fee on order size when it
    ///      fills, like any close.
    function liquidateToQueue(address trader) external nonReentrant returns (uint256) {
        return _liquidate(trader, true);
    }

    function _liquidate(address trader, bool toQueue) internal returns (uint256 reward) {
        if (trader == msg.sender) revert SelfLiquidation();
        _sync();
        BookStorage storage $ = _s();
        Position storage p = $.positions[trader];
        int256 size = p.size;
        uint256 mark = _mark();
        int256 equity = _equity(p, mark);
        if (!_belowMaintenance(p, mark)) revert NotLiquidatable();
        // already at the front of the queue: queueing it again would only leave a spent entry behind
        if (toQueue && $.pending[trader] == $.head + 1 && $.queue[$.head].size == _abs(size)) revert OrderPending();
        _cancelResting(false);
        _dropPending(trader);
        $.liquidating = trader;
        (uint256 closed, uint256 quote,) = _exit(trader, -size, !toQueue);
        $.liquidating = address(0);

        if (closed != 0) {
            reward = quote * $.params.liquidationRewardBps / BPS;
            if (reward > p.collateral) reward = p.collateral;
            p.collateral -= reward;
            $.positions[msg.sender].collateral += reward;
            // the fee on order size comes after the reward, so it never leaves a liquidation unpaid
            uint256 fee = quote * $.tradeFeeBps / BPS;
            if (fee > p.collateral) fee = p.collateral;
            p.collateral -= fee;
            $.totalCollateral -= fee;
            emit Liquidated(trader, msg.sender, size > 0 ? int256(closed) : -int256(closed), equity, reward);
        } else if (!toQueue) {
            revert NothingFilled();
        }
        if (toQueue && p.size != 0) _queueLiquidation(trader, -p.size);
        _placeResting(false);
    }

    /// @dev Puts what is left of a liquidation at the front of the queue
    function _queueLiquidation(address trader, int256 delta) internal {
        BookStorage storage $ = _s();
        uint256 left = _abs(delta);
        $.head = BookQueueLib.pushFront($.queue, $.pending, $.head, $.queueTotal == 0, trader, left);
        $.queueSide = delta > 0 ? int8(1) : int8(-1);
        $.queueTotal += left;
        emit Queued(trader, delta);
        emit LiquidationQueued(trader, msg.sender, delta);
    }

    // ============ Views ============

    function params() external view returns (Params memory) {
        return _s().params;
    }

    /// @notice The trader's settled position. A fill RISEx has made but nobody has settled yet is in `orderOf`.
    function positionOf(address trader) external view returns (Position memory) {
        return _s().positions[trader];
    }

    function sharesOf(address lp) external view returns (uint256) {
        return _s().shares[lp];
    }

    function totals()
        external
        view
        returns (uint256 totalShares, uint256 totalCollateral, int256 netSize, uint256 longOI, uint256 shortOI)
    {
        BookStorage storage $ = _s();
        return ($.totalShares, $.totalCollateral, $.netSize, $.longOI, $.shortOI);
    }

    /// @notice The queue against the resting order
    /// @return side +1 longs waiting, -1 shorts waiting, 0 empty
    /// @return waiting ETH still waiting, after fills RISEx has made that are not settled yet
    /// @return unsettled ETH RISEx has filled since the last settlement
    /// @return restingPrice Price of the resting order, 1e18 USD
    function queueView() public view returns (int8 side, uint256 waiting, uint256 unsettled, uint256 restingPrice) {
        BookStorage storage $ = _s();
        unsettled = _unsettled();
        return ($.queueSide, $.queueTotal - unsettled, unsettled, uint256($.restingTick) * $.market.stepPrice);
    }

    /// @notice The trader's order in the queue
    /// @return waiting Signed ETH still waiting
    /// @return filled Signed ETH RISEx has filled that the next transaction will turn into a position
    function orderOf(address trader) external view returns (int256 waiting, int256 filled) {
        BookStorage storage $ = _s();
        uint256 at = $.pending[trader];
        if (at == 0) return (0, 0);
        (uint256 size, uint256 got) = BookQueueLib.shareOf($.queue, $.head, at, _unsettled());
        int256 sign = int256($.queueSide);
        return (sign * int256(size - got), sign * int256(got));
    }

    /// @notice Life of the resting order in RISEx's 5-minute units; 0 means it rests until cancelled
    function restingTtlUnits() external view returns (uint16) {
        return _s().restingTtlUnits;
    }

    /// @notice About when RISEx stops filling the current resting order (unix seconds); 0 if it never expires or
    ///         none rests. Soon after this time the order may still be listed on RISEx but cannot fill: call
    ///         `tendOrder()`. RISEx's own boundary ran 3 seconds after this round time on testnet.
    function restingExpiresAt() external view returns (uint256) {
        return _s().restingExpiry;
    }

    /// @notice Fee on order size, in bps of each fill's value; see `setTradeFee`
    function tradeFeeBps() external view returns (uint16) {
        return _s().tradeFeeBps;
    }

    function markPrice() external view returns (uint256) {
        return _mark();
    }

    /// @notice Middle of RISEx's best bid and best ask, 1e18 USD; reverts when either side is empty
    function midPrice() external view returns (uint256 mid) {
        (mid,,) = _midStrict();
    }

    /// @notice The contract's position on RISEx; zero until its first deposit registers the account there
    function venueSize() public view returns (int256) {
        try perps.getPosition(marketId, address(this)) returns (IPerpsManager.Position memory p) {
            return int256(p.size);
        } catch {
            return 0;
        }
    }

    /// @notice Unrealised PnL of all traders together at mark
    function tradersPnl() public view returns (int256) {
        BookStorage storage $ = _s();
        return $.netSize * int256(_mark()) / int256(WAD) - $.sumEntryNotional;
    }

    /// @notice LPs' claim: RISEx account equity less what the book owes traders (collateral plus unrealised PnL)
    /// @dev Exact once fills are settled; state-changing LP functions settle first.
    function poolValue() public view returns (int256) {
        BookStorage storage $ = _s();
        return collateralManager.getAccountEquity(address(this)) - int256($.totalCollateral) - tradersPnl();
    }

    function equityOf(address trader) external view returns (int256) {
        return _equity(_s().positions[trader], _mark());
    }

    function isLiquidatable(address trader) external view returns (bool) {
        Position storage p = _s().positions[trader];
        return _belowMaintenance(p, _mark());
    }

    // ============ Internals: orders ============

    function _order(address trader, int256 delta, bool reducing) internal {
        _sync();
        _cancelResting(true);
        BookStorage storage $ = _s();
        Params memory pr = $.params;
        if ($.pending[trader] != 0) revert OrderPending();
        uint256 size = _abs(delta);
        if (size == 0 || size % $.market.stepSize != 0) revert BadSize();

        (uint256 mid,,) = _midStrict();
        uint256 mark = _mark();
        _gate(mid, mark, pr.maxMidMarkBps);

        Position storage p = $.positions[trader];
        if (reducing) {
            if (size > _abs(p.size)) revert BadSize();
            // a late self-close must not beat a pending liquidation
            if (_belowMaintenance(p, mark)) revert MustLiquidate();
        } else {
            if (pr.opensPaused) revert OpensPaused();
            if (p.size != 0 && (p.size > 0) != (delta > 0)) revert FlipNotAllowed();
            if (size < uint256($.market.minOrderStep) * $.market.stepSize) revert BadSize();
            bool sameSide = $.queueSide != 0 && ($.queueSide > 0) == (delta > 0);
            uint256 side = (delta > 0 ? $.longOI : $.shortOI) + (sameSide ? $.queueTotal : 0) + size;
            if (side > (delta > 0 ? pr.maxLongOI : pr.maxShortOI)) revert OICap();
        }

        (uint256 left,) = _matchQueue(trader, delta, mid);
        if (left != 0) {
            $.queue.push(BookQueueLib.Entry(trader, left));
            $.pending[trader] = $.queue.length;
            $.queueSide = delta > 0 ? int8(1) : int8(-1);
            $.queueTotal += left;
            emit Queued(trader, delta > 0 ? int256(left) : -int256(left));
        }

        if (!reducing) {
            _requireMargin(trader, mark);
            int256 value = poolValue();
            if (value < 0 || uint256(value) < _requiredCover(mark)) revert PoolCover();
        }
        _placeResting(true);
    }

    /// @dev Fills `delta` against traders waiting on the other side, oldest first, at `price`. Returns what is left
    ///      and any amount `trader` lost past their margin.
    function _matchQueue(address trader, int256 delta, uint256 price)
        internal
        returns (uint256 left, uint256 shortfall)
    {
        BookStorage storage $ = _s();
        left = _abs(delta);
        if ($.queueSide == 0 || ($.queueSide > 0) == (delta > 0)) return (left, 0);
        int256 sign = delta > 0 ? int256(1) : int256(-1);
        uint256 i = $.head;
        uint256 n = $.queue.length;
        while (left != 0 && i < n) {
            BookQueueLib.Entry storage e = $.queue[i];
            uint256 take = e.size < left ? e.size : left;
            if (take != 0) {
                e.size -= take;
                left -= take;
                $.queueTotal -= take;
                _applyFill(e.trader, -sign * int256(take), price, Source.Queue);
                shortfall += _applyFill(trader, sign * int256(take), price, Source.Queue);
            }
            if (e.size == 0) {
                if ($.pending[e.trader] == i + 1) $.pending[e.trader] = 0;
                ++i;
            }
        }
        $.head = i;
        if ($.queueTotal == 0) {
            $.queueSide = 0;
            $.head = $.queue.length;
        }
    }

    /// @dev Closes `delta` of `trader`'s position: waiting traders first at mid (mark when the book is one-sided),
    ///      then, with `venue` set, an immediate RISEx order. Returns the size closed, its USD value and any
    ///      shortfall past the margin.
    function _exit(address trader, int256 delta, bool venue)
        internal
        returns (uint256 closed, uint256 quote, uint256 shortfall)
    {
        uint256 mark = _mark();
        // a mid the gate would refuse for an open is not used for a match either: fall back to mark
        (uint256 price, bool ok) = _midLenient();
        if (!ok || !_inGate(price, mark)) price = mark;
        uint256 left;
        (left, shortfall) = _matchQueue(trader, delta, price);
        closed = _abs(delta) - left;
        quote = closed * price / WAD;
        if (!venue || left / _s().market.stepSize == 0) return (closed, quote, shortfall);

        (uint256 filled, uint256 value) = _marketOrder(delta > 0, left, mark);
        if (filled != 0) {
            // the quote change carries RISEx's taker fee, so the trader pays it
            shortfall += _applyFill(
                trader, delta > 0 ? int256(filled) : -int256(filled), value * WAD / filled, Source.Market
            );
            closed += filled;
            quote += value;
        }
    }

    /// @dev Sends an immediate-or-cancel order limited at mark plus or minus `marketSlippageBps`. Returns the ETH
    ///      filled and the USD paid or received, read from the change in the RISEx account.
    function _marketOrder(bool buy, uint256 size, uint256 mark) internal returns (uint256 filled, uint256 value) {
        BookStorage storage $ = _s();
        uint256 slip = $.params.marketSlippageBps;
        uint256 limit = buy
            ? mark * (BPS + slip) / BPS / $.market.stepPrice
            : (mark * (BPS - slip) / BPS + $.market.stepPrice - 1) / $.market.stepPrice;
        IPerpsManager.Position memory a = perps.getPosition(marketId, address(this));
        int256 cash = collateralManager.getTokenBalance(address(this), address(usdc));
        // RISEx refuses an order under its minimum size; then nothing fills and the rest stays open
        uint256 gasBefore = gasleft();
        try this.placeFromSelf(
            buy, size / $.market.stepSize, limit, false, IPerpsManager.TimeInForce.ImmediateOrCancel
        ) {}
        catch {
            _requireRefusal(gasBefore);
        }
        IPerpsManager.Position memory b = perps.getPosition(marketId, address(this));
        filled = _abs(int256(b.size) - int256(a.size));
        // What the trade paid or received, fees included: RISEx moves the cost basis through `quoteAmount` and
        // realised PnL through the collateral balance, so the two changes together are the cash value.
        cash = collateralManager.getTokenBalance(address(this), address(usdc)) - cash;
        value = _abs(cash + int256(b.quoteAmount) - int256(a.quoteAmount));
        $.venueSynced = int256(b.size);
    }

    /// @dev Applies a fill to a trader's position: adds at `price`, or reduces and realises PnL less the win fee.
    ///      Either way the trader pays the fee on order size, capped at the margin they have left. `fee` in the
    ///      event is both fees together. Margin given up as a fee leaves `totalCollateral`, which is how the pool
    ///      receives it.
    function _applyFill(address trader, int256 delta, uint256 price, Source source)
        internal
        returns (uint256 shortfall)
    {
        BookStorage storage $ = _s();
        Position storage p = $.positions[trader];
        int256 oldSize = p.size;
        uint256 oldEntry = p.entryPrice;
        uint256 absDelta = _abs(delta);
        int256 realized;
        uint256 fee;

        if (oldSize == 0 || (oldSize > 0) == (delta > 0)) {
            int256 newSize = oldSize + delta;
            p.entryPrice = (_abs(oldSize) * oldEntry + absDelta * price) / _abs(newSize);
            p.size = newSize;
            if (delta > 0) $.longOI += absDelta;
            else $.shortOI += absDelta;
            fee = _tradeFee(absDelta, price);
            if (fee > p.collateral) fee = p.collateral;
            if (fee != 0) {
                p.collateral -= fee;
                $.totalCollateral -= fee;
            }
        } else {
            // orders never exceed the position they reduce, and nothing else changes it while they wait
            realized = -delta * (int256(price) - int256(oldEntry)) / int256(WAD);
            p.size = oldSize + delta;
            if (p.size == 0) p.entryPrice = 0;
            if (oldSize > 0) $.longOI -= absDelta;
            else $.shortOI -= absDelta;
            if (realized > 0) fee = uint256(realized) * $.params.winFeeBps / BPS;
            int256 next = int256(p.collateral) + realized - int256(fee);
            uint256 newCollateral;
            if (next < 0) {
                shortfall = uint256(-next);
                emit BadDebt(trader, shortfall);
            } else {
                newCollateral = uint256(next);
                uint256 tradeFee = trader == $.liquidating ? 0 : _tradeFee(absDelta, price);
                if (tradeFee > newCollateral) tradeFee = newCollateral;
                newCollateral -= tradeFee;
                fee += tradeFee;
            }
            $.totalCollateral = $.totalCollateral - p.collateral + newCollateral;
            p.collateral = newCollateral;
        }

        $.netSize += delta;
        $.sumEntryNotional += _contrib(p.size, p.entryPrice) - _contrib(oldSize, oldEntry);
        emit Filled(trader, delta, price, p.size, realized, fee, source);
    }

    function _dropPending(address trader) internal {
        BookStorage storage $ = _s();
        uint256 size = BookQueueLib.drop($.queue, $.pending, trader);
        if (size == 0) return;
        $.queueTotal -= size;
        emit QueueCancelled(trader, $.queueSide > 0 ? int256(size) : -int256(size));
        if ($.queueTotal == 0) {
            $.queueSide = 0;
            $.head = $.queue.length;
        }
    }

    // ============ Internals: the RISEx mirror ============

    /// @dev ETH RISEx has filled on the resting order since the last settlement
    function _unsettled() internal view returns (uint256) {
        BookStorage storage $ = _s();
        int256 moved = venueSize() - $.venueSynced;
        if (moved == 0 || $.queueSide == 0 || (moved > 0) != ($.queueSide > 0)) return 0;
        uint256 filled = _abs(moved);
        return filled > $.queueTotal ? $.queueTotal : filled;
    }

    /// @dev Turns RISEx fills on the resting order into positions for the head of the queue, at the resting price
    function _sync() internal {
        BookStorage storage $ = _s();
        int256 venue = venueSize();
        int256 moved = venue - $.venueSynced;
        if (moved == 0) return;
        uint256 filled = _unsettled();
        if (filled != _abs(moved)) emit VenueMismatch($.venueSynced + int256($.queueSide) * int256(filled), venue);
        $.venueSynced = venue;
        if (filled == 0) return;

        uint256 price = uint256($.restingTick) * $.market.stepPrice;
        int256 sign = int256($.queueSide);
        uint256 i = $.head;
        uint256 left = filled;
        while (left != 0) {
            BookQueueLib.Entry storage e = $.queue[i];
            uint256 take = e.size < left ? e.size : left;
            if (take != 0) {
                e.size -= take;
                left -= take;
                _applyFill(e.trader, sign * int256(take), price, Source.Resting);
            }
            if (e.size == 0) {
                if ($.pending[e.trader] == i + 1) $.pending[e.trader] = 0;
                ++i;
            }
        }
        $.head = i;
        $.queueTotal -= filled;
        if ($.queueTotal == 0) {
            $.queueSide = 0;
            $.head = $.queue.length;
        }
    }

    /// @dev Cancels whatever this account has resting. RISEx reuses order ids, so the open-order list is the
    ///      only safe reference.
    /// @dev `strict` lets a RISEx or router refusal revert the call. Exits and liquidations pass false: a cancel
    ///      that cannot be sent must not stop a trader leaving. The order then stays on RISEx as it is, and
    ///      `_placeResting` places nothing beside it.
    function _cancelResting(bool strict) internal {
        uint256 open_ = perps.getTotalOpenOrders(marketId, address(this));
        if (open_ == 0) return;
        uint40[] memory ids = perps.getOpenOrders(marketId, address(this), 0, open_);
        if (strict) {
            _venueCancel(ids);
        } else {
            uint256 gasBefore = gasleft();
            try this.cancelFromSelf(ids) {}
            catch {
                _requireRefusal(gasBefore);
            }
        }
    }

    /// @dev A failure this contract tolerates must be a refusal by RISEx or the router, not a call running out of
    ///      gas. Gas estimators look for the least gas at which a transaction succeeds; without this they settle
    ///      on the amount that starves the inner call, and the cancel or order is silently skipped.
    ///      When a call many frames deep runs out of gas, each frame on the way back keeps 1/64 of what it had,
    ///      so up to about a fifth of the gas can come back here. A refusal comes back with most of it. Half is
    ///      the line: a caller who sent too little is told so and sends more.
    function _requireRefusal(uint256 gasBefore) private view {
        if (gasleft() < gasBefore / 2) revert GasTooLow();
    }

    /// @dev Only callable by this contract: lets an exit or a liquidation catch a refused cancel
    function cancelFromSelf(uint40[] calldata ids) external {
        if (msg.sender != address(this)) revert BadParams();
        _venueCancel(ids);
    }

    /// @dev Places one post-only order at the mid for the whole queue. Skipped when the queue is empty, is under
    ///      RISEx's minimum order size, or the book has no mid. `strict` lets a RISEx refusal revert the call;
    ///      exits and liquidations pass false so they can never be blocked by it.
    function _placeResting(bool strict) internal {
        BookStorage storage $ = _s();
        uint256 steps = $.queueTotal / $.market.stepSize;
        if (steps == 0) {
            $.restingTick = 0;
            $.restingExpiry = 0;
            return;
        }
        // never two orders: one that could not be cancelled stays the only one until a later call removes it
        if (perps.getTotalOpenOrders(marketId, address(this)) != 0) {
            emit RestingSkipped($.queueTotal);
            return;
        }
        (uint256 bid, uint256 ask) = _bbo();
        if (
            steps < $.market.minOrderStep || bid == 0 || ask <= bid
                || !_inGate((bid + ask) * $.market.stepPrice / 2, _mark())
        ) {
            // no order rather than one at a price the book has been pushed to
            $.restingTick = 0;
            $.restingExpiry = 0;
            emit RestingSkipped($.queueTotal);
            return;
        }
        bool buy = $.queueSide > 0;
        // post-only: a buy rounds down and a sell rounds up, so a one-tick spread rests at the touch
        uint256 tick = buy ? (bid + ask) / 2 : (bid + ask + 1) / 2;
        uint16 ttl = $.restingTtlUnits;
        IPerpsManager.TimeInForce tif =
            ttl == 0 ? IPerpsManager.TimeInForce.GoodTillCancelled : IPerpsManager.TimeInForce.GoodTillTime;
        if (strict) {
            _place(buy, steps, tick, true, tif);
        } else {
            uint256 gasBefore = gasleft();
            try this.placeFromSelf(buy, steps, tick, true, tif) {}
            catch {
                _requireRefusal(gasBefore);
                $.restingTick = 0;
                $.restingExpiry = 0;
                emit RestingSkipped($.queueTotal);
                return;
            }
        }
        // RISEx expires on 5-minute clock boundaries: the order dies at the `ttl`-th boundary from now
        $.restingExpiry = ttl == 0 ? 0 : uint40((block.timestamp / TTL_UNIT + ttl) * TTL_UNIT);
        $.restingTick = uint24(tick);
        emit RestingPlaced(buy, steps * $.market.stepSize, uint24(tick));
    }

    /// @dev Only callable by this contract: lets an exit or a liquidation catch a RISEx refusal
    function placeFromSelf(bool buy, uint256 steps, uint256 tick, bool postOnly, IPerpsManager.TimeInForce tif)
        external
    {
        if (msg.sender != address(this)) revert BadParams();
        _place(buy, steps, tick, postOnly, tif);
    }

    function _place(bool buy, uint256 steps, uint256 tick, bool postOnly, IPerpsManager.TimeInForce tif) internal {
        if (steps > type(uint32).max || tick > type(uint24).max) revert BadSize();
        _venuePlace(
            buy,
            uint32(steps),
            uint24(tick),
            postOnly,
            tif,
            tif == IPerpsManager.TimeInForce.GoodTillTime ? _s().restingTtlUnits : 0
        );
    }

    /// @dev Places one limit order on RISEx for this contract's account; `ttlUnits` is nonzero only for good-till-time
    function _venuePlace(
        bool buy,
        uint32 steps,
        uint24 tick,
        bool postOnly,
        IPerpsManager.TimeInForce tif,
        uint16 ttlUnits
    ) internal virtual;

    /// @dev Cancels this account's resting orders `ids` on RISEx
    function _venueCancel(uint40[] memory ids) internal virtual;

    /// @dev RISEx's best bid and best ask in ticks; 0 for an empty side
    function _bbo() internal view returns (uint256 bid, uint256 ask) {
        IRISExBook book = IRISExBook(IRISExBookRegistry(address(perps)).getOrdersManager());
        bid = book.getBestPrice(address(perps), marketId, 0, 1);
        ask = book.getBestPrice(address(perps), marketId, 1, 1);
    }

    function _midLenient() internal view returns (uint256 mid, bool ok) {
        (uint256 bid, uint256 ask) = _bbo();
        if (bid == 0 || ask <= bid) return (0, false);
        return ((bid + ask) * _s().market.stepPrice / 2, true);
    }

    function _midStrict() internal view returns (uint256 mid, uint256 bid, uint256 ask) {
        (bid, ask) = _bbo();
        if (bid == 0 || ask <= bid) revert NoBook();
        mid = (bid + ask) * _s().market.stepPrice / 2;
    }

    // ============ Internals: checks and math ============

    /// @dev Initial margin on the trader's position plus whatever they have queued to open, and the fee that
    ///      queued part will pay when it fills
    function _requireMargin(address trader, uint256 mark) internal view {
        BookStorage storage $ = _s();
        Position storage p = $.positions[trader];
        uint256 exposure = _abs(p.size);
        uint256 at = $.pending[trader];
        uint256 queued;
        if (at != 0 && (p.size == 0 || (p.size > 0) == ($.queueSide > 0))) queued = $.queue[at - 1].size;
        exposure += queued;
        if (exposure == 0) return;
        uint256 need = exposure * mark / WAD / $.params.maxLeverage + _tradeFee(queued, mark);
        if (_equity(p, mark) < int256(need)) revert InsufficientMargin();
    }

    function _tradeFee(uint256 size, uint256 price) internal view returns (uint256) {
        return size * price / WAD * _s().tradeFeeBps / BPS;
    }

    function _gate(uint256 mid, uint256 mark, uint16) internal view {
        if (!_inGate(mid, mark)) revert PriceGate(mid, mark);
    }

    function _inGate(uint256 mid, uint256 mark) internal view returns (bool) {
        uint256 gap = mid > mark ? mid - mark : mark - mid;
        return mark != 0 && gap * BPS <= mark * _s().params.maxMidMarkBps;
    }

    function _requiredCover(uint256 mark) internal view returns (uint256) {
        BookStorage storage $ = _s();
        uint256 side = $.longOI > $.shortOI ? $.longOI : $.shortOI;
        return side * mark / WAD * $.params.poolCoverBps / BPS;
    }

    function _pull(uint256 amount) internal {
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        usdc.forceApprove(address(collateralManager), amount);
        collateralManager.deposit(address(this), address(usdc), amount);
    }

    function _mark() internal view returns (uint256) {
        return oracle.getPerpsMarkPrice(marketId);
    }

    function _belowMaintenance(Position storage p, uint256 mark) internal view returns (bool) {
        int256 size = p.size;
        return size != 0 && _equity(p, mark) < int256(_notional(size, mark) * _s().params.maintenanceBps / BPS);
    }

    function _equity(Position storage p, uint256 mark) internal view returns (int256) {
        return int256(p.collateral) + p.size * (int256(mark) - int256(p.entryPrice)) / int256(WAD);
    }

    function _notional(int256 size, uint256 mark) internal pure returns (uint256) {
        return _abs(size) * mark / WAD;
    }

    function _contrib(int256 size, uint256 entry) internal pure returns (int256) {
        return size * int256(entry) / int256(WAD);
    }

    function _abs(int256 x) internal pure returns (uint256) {
        return x >= 0 ? uint256(x) : uint256(-x);
    }

    function _s() internal pure returns (BookStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
