// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {TestnetSetup} from "./TestnetSetup.sol";
import {SyntheticQueueBook} from "../../src/synthetic-book/SyntheticQueueBook.sol";
import {
    SyntheticQueueBookCore,
    IRISExBook,
    IRISExBookRegistry
} from "../../src/synthetic-book/SyntheticQueueBookCore.sol";
import {IPerpsManager} from "../../src/core/interfaces/IPerpsManager.sol";
import {ICollateralManager} from "../../src/core/interfaces/ICollateralManager.sol";

interface IOrdersView {
    struct Order {
        uint32 sizeSteps;
        uint32 filledSteps;
        int16 feeBps;
        uint16 builderFeeBps;
        uint24 tick;
        uint32 epochId;
        uint16 builderId;
    }

    function getOrder(address protocol, uint16 marketId, uint40 orderId) external view returns (Order memory);
}

/// @dev A plain RISEx account standing in for the rest of the venue: it fills the book's resting order and
///      moves the market
contract VenueActor {
    address constant USDC = 0x8c49BaEeC2Ea2356598Ef33eA5dd52267643E677;
    address constant CM = 0x12a62F302E2083bB75D28a4087367580741ad000;
    address constant PERPS = 0x6B3cb699940a1A1814c71b8260a01eaC86f26572;

    function deposit(uint256 amount) external {
        IERC20(USDC).approve(CM, amount);
        ICollateralManager(CM).deposit(address(this), USDC, amount);
    }

    function place(bool buy, uint256 steps, uint256 tick, bool rest) external {
        IPerpsManager(PERPS)
            .placeOrder(
                IPerpsManager.PlaceOrderParams({
                    marketId: 2,
                    sizeSteps: uint32(steps),
                    priceTicks: uint24(tick),
                    ttlUnits: 0,
                    side: buy ? IPerpsManager.OrderSide.Buy : IPerpsManager.OrderSide.Sell,
                    stpMode: IPerpsManager.STPMode.ExpireMaker,
                    orderType: IPerpsManager.OrderType.Limit,
                    postOnly: rest,
                    reduceOnly: false,
                    timeInForce: rest
                        ? IPerpsManager.TimeInForce.GoodTillCancelled
                        : IPerpsManager.TimeInForce.ImmediateOrCancel,
                    headerVersion: 0,
                    builderId: 0
                })
            );
    }
}

/// @notice The queue design against a RISE testnet fork: every order, cancel and fill runs through RISEx's own code
contract SyntheticQueueBookTest is TestnetSetup {
    uint256 constant STEP = 1e15; // 0.001 ETH
    uint256 constant TICK = 1e16; // $0.01

    SyntheticQueueBookCore book;
    VenueActor venue;
    IRISExBook orders;

    address lp = makeAddr("lp");
    address ana = makeAddr("ana");
    address ben = makeAddr("ben");
    address cy = makeAddr("cy");
    address dee = makeAddr("dee");
    address keeper = makeAddr("keeper");

    uint256 mark0;
    uint256 index0;

    function setUp() public {
        _forkTestnet();
        mark0 = markPrice();
        index0 = indexPrice();
        mockPrices(index0, mark0);
        orders = IRISExBook(IRISExBookRegistry(PERPS_MANAGER).getOrdersManager());

        book = SyntheticQueueBookCore(_deployBook());
        vm.label(address(book), "QueueBook");

        venue = new VenueActor();
        grantOrderRole(address(venue));
        deal(USDC, address(venue), 5_000_000e6);
        venue.deposit(5_000_000e6);

        _fund(lp, 10_000e6);
        vm.prank(lp);
        book.addLiquidity(10_000e6);
        _margin(ana, 1_000e6);
        _margin(ben, 1_000e6);
        _margin(cy, 1_000e6);
        _margin(dee, 1_000e6);
    }

    /// @dev The book under test. Here: the one that holds RISEx's order role and places its own orders.
    function _deployBook() internal virtual returns (address) {
        SyntheticQueueBook impl =
            new SyntheticQueueBook(PERPS_MANAGER, COLLATERAL_MANAGER, RISEX_ORACLE, USDC, ETH_MARKET, ROUTER);
        address proxy = address(
            new ERC1967Proxy(address(impl), abi.encodeCall(SyntheticQueueBookCore.initialize, (DEPLOYER, _params())))
        );
        grantOrderRole(proxy);
        return proxy;
    }

    function _params() internal pure returns (SyntheticQueueBookCore.Params memory) {
        return SyntheticQueueBookCore.Params({
            maxLongOI: 20e18,
            maxShortOI: 20e18,
            maxLeverage: 20,
            maintenanceBps: 250,
            winFeeBps: 200,
            liquidationRewardBps: 50,
            maxMidMarkBps: 100,
            marketSlippageBps: 100,
            poolCoverBps: 1_000,
            opensPaused: false
        });
    }

    // ============ Helpers ============

    function _fund(address who, uint256 amount) internal {
        deal(USDC, who, amount);
        vm.prank(who);
        IERC20(USDC).approve(address(book), type(uint256).max);
    }

    function _margin(address who, uint256 amount) internal {
        _fund(who, amount);
        vm.prank(who);
        book.depositMargin(amount);
    }

    function _open(address who, bool long, uint256 size) internal {
        vm.prank(who);
        book.open(long, size);
    }

    function _bbo() internal view returns (uint256 bid, uint256 ask) {
        bid = orders.getBestPrice(PERPS_MANAGER, ETH_MARKET, 0, 1);
        ask = orders.getBestPrice(PERPS_MANAGER, ETH_MARKET, 1, 1);
    }

    /// @dev The venue trades `size` ETH against the book's resting order, at that order's price
    function _hitResting(uint256 size) internal {
        (int8 side,,, uint256 price) = book.queueView();
        venue.place(side < 0, size / STEP, price / TICK, false);
    }

    function _net() internal view returns (int256 n) {
        (,, n,,) = book.totals();
    }

    function _size(address who) internal view returns (int256) {
        return book.positionOf(who).size;
    }

    /// @dev The book's one resting order: signed open size (buy > 0) and price in ticks; zeros when there is none
    function _resting() internal view returns (int256 openSize, uint256 tick) {
        uint256 n = IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH_MARKET, address(book));
        assertLe(n, 1, "at most one resting order");
        if (n == 0) return (0, 0);
        uint40 id = IPerpsManager(PERPS_MANAGER).getOpenOrders(ETH_MARKET, address(book), 0, 1)[0];
        IOrdersView.Order memory o = IOrdersView(address(orders)).getOrder(PERPS_MANAGER, ETH_MARKET, id);
        (int8 side,,,) = book.queueView();
        openSize = int256(side) * int256(uint256(o.sizeSteps - o.filledSteps) * STEP);
        tick = o.tick;
    }

    /// @dev The two invariants of the design
    function _assertMirrored() internal view {
        (int8 side, uint256 waiting, uint256 unsettled,) = book.queueView();
        // the traders' net, plus fills not yet settled, is the RISEx position
        assertEq(_net() + int256(side) * int256(unsettled), book.venueSize(), "net != RISEx position");
        // the resting order is the queue
        (int256 open_,) = _resting();
        if (waiting >= 100 * STEP) assertEq(open_, int256(side) * int256(waiting), "resting order != queue");
        else assertEq(open_, 0, "order under the venue minimum");
        if (waiting == 0 && unsettled == 0) assertEq(side, 0, "empty queue keeps a side");
    }

    /// @dev Moves RISEx's ETH book and mark to about `bps` from where they are (negative = down)
    function _moveMarket(int256 bps) internal returns (uint256 mark) {
        return _moveBook(bps, true);
    }

    /// @dev Moves the book; `withMark` false leaves RISEx's mark where it was, as a manipulator would
    function _moveBook(int256 bps, bool withMark) internal returns (uint256 mark) {
        (uint256 bid, uint256 ask) = _bbo();
        uint256 target = uint256(int256((bid + ask) / 2) * (10_000 + bps) / 10_000);
        mark = target * TICK;
        if (withMark) mockPrices(mark * index0 / mark0, mark);
        // take out everything between here and the target, then quote tightly around it
        venue.place(bps > 0, 4_000_000, target, false);
        venue.place(true, 50_000, target - 5, true);
        venue.place(false, 50_000, target + 5, true);
        (bid, ask) = _bbo();
        assertApproxEqAbs((bid + ask) / 2, target, 6, "book did not move");
    }

    // ============ Opening ============

    function test_longIntoEmptyQueue_restsAtMid_noPosition() public {
        (uint256 bid, uint256 ask) = _bbo();
        _open(ana, true, 0.5e18);

        assertEq(_size(ana), 0, "queued, not filled");
        (int256 waiting, int256 filled) = book.orderOf(ana);
        assertEq(waiting, 0.5e18);
        assertEq(filled, 0);
        (int256 open_, uint256 tick) = _resting();
        assertEq(open_, 0.5e18, "resting buy for the queue");
        assertEq(tick, (bid + ask) / 2, "at the mid");
        assertGt(tick, bid);
        assertLt(tick, ask);
        assertEq(book.venueSize(), 0, "nothing traded");
        _assertMirrored();
    }

    function test_restingFill_becomesPositionAtRestingPrice() public {
        _open(ana, true, 0.5e18);
        (,,, uint256 price) = book.queueView();
        _hitResting(0.5e18);

        // RISEx filled it; nobody has transacted yet, and the views already say so
        assertEq(book.venueSize(), 0.5e18);
        assertEq(_size(ana), 0);
        (int256 waiting, int256 filled) = book.orderOf(ana);
        assertEq(waiting, 0);
        assertEq(filled, 0.5e18);
        _assertMirrored();

        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(ana), 0.5e18);
        assertEq(book.positionOf(ana).entryPrice, price, "entry is the resting order's price");
        (int8 side,,,) = book.queueView();
        assertEq(side, 0);
        _assertMirrored();
    }

    function test_longIntoBiggerShortQueue_matchesAtMid_noVenueTrade() public {
        // the mid a match uses is read after the book's own order is cancelled, so it is the venue's mid
        (uint256 bid, uint256 ask) = _bbo();
        uint256 mid = (bid + ask) * TICK / 2;
        _open(ben, false, 0.6e18);
        _open(cy, false, 0.4e18);
        (int256 open_,) = _resting();
        assertEq(open_, -1e18);

        _open(ana, true, 0.5e18);

        assertEq(_size(ana), 0.5e18);
        assertEq(_size(ben), -0.5e18, "oldest short first");
        assertEq(_size(cy), 0);
        assertEq(book.positionOf(ana).entryPrice, mid);
        assertEq(book.positionOf(ben).entryPrice, mid);
        (int256 benWaiting,) = book.orderOf(ben);
        assertEq(benWaiting, -0.1e18);
        (open_,) = _resting();
        assertEq(open_, -0.5e18, "resting sell shrinks to the queue");
        assertEq(book.venueSize(), 0, "nothing traded on RISEx");
        _assertMirrored();
    }

    function test_longIntoSmallerShortQueue_flipsTheQueue() public {
        _open(ben, false, 0.2e18);
        _open(ana, true, 0.5e18);

        assertEq(_size(ben), -0.2e18);
        assertEq(_size(ana), 0.2e18);
        (int8 side, uint256 waiting,,) = book.queueView();
        assertEq(side, 1, "queue is now long");
        assertEq(waiting, 0.3e18);
        (int256 open_,) = _resting();
        assertEq(open_, 0.3e18, "resting buy for the leftover");
        assertEq(book.venueSize(), 0);
        _assertMirrored();
    }

    function test_longIntoLongQueue_oneOrderForTheWholeQueue() public {
        _open(dee, true, 0.5e18);
        _open(ana, true, 0.5e18);

        (int256 open_,) = _resting();
        assertEq(open_, 1e18, "one resting buy, both orders");
        assertEq(_size(dee), 0);
        assertEq(_size(ana), 0);
        _assertMirrored();
    }

    function test_partialFillBetweenTrades_settlesOldestFirst() public {
        _open(dee, true, 0.6e18);
        _open(ana, true, 0.3e18);
        (,,, uint256 price) = book.queueView();
        _hitResting(0.7e18);

        (int256 w, int256 f) = book.orderOf(dee);
        assertEq(w, 0);
        assertEq(f, 0.6e18);
        (w, f) = book.orderOf(ana);
        assertEq(w, 0.2e18);
        assertEq(f, 0.1e18);
        _assertMirrored();

        _open(cy, true, 0.2e18);
        assertEq(_size(dee), 0.6e18);
        assertEq(_size(ana), 0.1e18);
        assertEq(book.positionOf(dee).entryPrice, price);
        assertEq(book.positionOf(ana).entryPrice, price);
        assertEq(_size(cy), 0);
        (int256 open_,) = _resting();
        assertEq(open_, 0.4e18, "ana's 0.2 and cy's 0.2");
        _assertMirrored();
    }

    function test_remainderUnderVenueMinimum_waitsWithoutAnOrder() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.45e18);
        vm.prank(keeper);
        book.tendOrder();

        assertEq(_size(ana), 0.45e18);
        (int8 side, uint256 waiting,,) = book.queueView();
        assertEq(side, 1);
        assertEq(waiting, 0.05e18, "still owed");
        (int256 open_,) = _resting();
        assertEq(open_, 0, "0.05 ETH is under RISEx's 0.1 minimum");
        // a short arriving still matches it
        _open(ben, false, 0.1e18);
        assertEq(_size(ana), 0.5e18);
        assertEq(_size(ben), -0.05e18);
        _assertMirrored();
    }

    // ============ Keeping the order current ============

    function test_tendOrder_repricesToTheNewMid() public {
        _open(ana, true, 0.5e18);
        (, uint256 before) = _resting();
        // someone bids above our order: the mid moves up
        (, uint256 ask) = _bbo();
        venue.place(true, 1_000, ask - 2, true);

        vm.prank(keeper);
        book.tendOrder();
        (int256 open_, uint256 tick) = _resting();
        assertEq(open_, 0.5e18);
        assertGt(tick, before, "moved up with the mid");
        assertEq(tick, ask - 1);
        _assertMirrored();
    }

    function test_cancelQueued_removesTheWaitingPart() public {
        _open(dee, true, 0.6e18);
        _open(ana, true, 0.3e18);
        _hitResting(0.7e18);

        vm.prank(ana);
        book.cancelQueued();
        assertEq(_size(ana), 0.1e18, "the filled part is hers");
        assertEq(_size(dee), 0.6e18);
        (int8 side, uint256 waiting,,) = book.queueView();
        assertEq(side, 0);
        assertEq(waiting, 0);
        (int256 open_,) = _resting();
        assertEq(open_, 0);
        _assertMirrored();

        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.NothingQueued.selector);
        book.cancelQueued();
    }

    // ============ Closing ============

    function test_closeThroughQueue_matchesAnOpeningTrader() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.5e18);
        vm.prank(ana);
        book.close(0.5e18);

        assertEq(_size(ana), 0.5e18, "still in the position while the close waits");
        (int256 open_,) = _resting();
        assertEq(open_, -0.5e18);
        _assertMirrored();

        // ben opens a long: he takes over ana's exposure and RISEx is not touched
        int256 venueBefore = book.venueSize();
        _open(ben, true, 0.5e18);
        assertEq(_size(ana), 0);
        assertEq(_size(ben), 0.5e18);
        assertEq(book.venueSize(), venueBefore);
        _assertMirrored();
    }

    function test_closeAtMarket_sellsOnVenue_traderPaysTheSpread() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.5e18);
        vm.prank(keeper);
        book.tendOrder();
        uint256 entry = book.positionOf(ana).entryPrice;
        uint256 collateral = book.positionOf(ana).collateral;
        int256 pool = book.poolValue();

        vm.prank(ana);
        book.closeAtMarket(0.5e18, 0);

        assertEq(_size(ana), 0);
        assertEq(book.venueSize(), 0, "hedge unwound in the same transaction");
        uint256 lost = collateral - book.positionOf(ana).collateral;
        assertGt(lost, 0, "crossing the spread and the taker fee cost her");
        assertLt(lost, 0.5e18 * entry / 1e18 * 20 / 10_000, "but under 20 bp");
        assertGe(book.poolValue(), pool - 0.01e18, "the pool did not pay for it");
        _assertMirrored();
    }

    function test_closeAtMarket_respectsWorstPrice() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.5e18);
        vm.prank(ana);
        vm.expectPartialRevert(SyntheticQueueBookCore.Slippage.selector);
        book.closeAtMarket(0.5e18, mark0 * 2);
    }

    // ============ Hedged pool, fees ============

    function test_priceMove_poolIsFlat_winnerPaysTheFee() public {
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        uint256 entry = book.positionOf(ana).entryPrice;
        int256 pool = book.poolValue();

        uint256 mark = _moveMarket(200);
        assertApproxEqAbs(book.poolValue(), pool, 0.05e18, "a 2% move does not touch the pool");
        assertApproxEqAbs(book.equityOf(ana), 1_000e18 + int256(mark) - int256(entry), 1e12);

        // she closes through the queue; the venue lifts the resting sell
        vm.prank(ana);
        book.close(1e18);
        (,,, uint256 exit) = book.queueView();
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();

        uint256 profit = exit - entry;
        assertEq(_size(ana), 0);
        assertEq(book.positionOf(ana).collateral, 1_000e18 + profit - profit * 200 / 10_000, "2% of the win");
        assertApproxEqAbs(book.poolValue(), pool + int256(profit * 200 / 10_000), 0.5e18, "the fee is the pool's");
        assertEq(book.venueSize(), 0);
        _assertMirrored();
    }

    // ============ Liquidation ============

    function test_liquidation_sellsOnVenue_rewardFromWhatIsLeft() public {
        vm.prank(ana);
        book.withdrawMargin(880e6); // 120 left: just over 1/20 of 1 ETH
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        vm.expectRevert(SyntheticQueueBookCore.NotLiquidatable.selector);
        vm.prank(keeper);
        book.liquidate(ana);

        _moveMarket(-400); // loses about 82 of her 120; maintenance is about 50
        assertTrue(book.isLiquidatable(ana));
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.MustLiquidate.selector);
        book.close(1e18);

        int256 pool = book.poolValue();
        vm.prank(keeper);
        uint256 reward = book.liquidate(ana);

        assertEq(_size(ana), 0);
        assertEq(book.venueSize(), 0, "sold on RISEx in the same transaction");
        assertGt(reward, 0);
        assertEq(book.positionOf(keeper).collateral, reward);
        assertGt(book.positionOf(ana).collateral, 0, "what is left after slippage and reward stays hers");
        assertGe(book.poolValue(), pool - 0.01e18, "her margin paid for the slippage, not the pool");
        _assertMirrored();
    }

    function test_marketClose_refusedWhenItWouldLeaveADebt_liquidationTakesIt() public {
        vm.prank(ana);
        book.withdrawMargin(880e6);
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();

        _moveMarket(-700); // loses about 144 against 120 of margin
        vm.prank(ana);
        vm.expectPartialRevert(SyntheticQueueBookCore.CloseExceedsEquity.selector);
        book.closeAtMarket(1e18, 0);
        assertEq(_size(ana), 1e18, "the refused close changed nothing");

        int256 pool = book.poolValue();
        vm.prank(keeper);
        book.liquidate(ana);
        assertEq(_size(ana), 0);
        assertEq(book.positionOf(ana).collateral, 0);
        assertEq(book.venueSize(), 0);
        assertLt(book.poolValue(), pool, "the pool absorbed the shortfall");
        assertGt(book.poolValue(), pool - 40e18);
        _assertMirrored();
    }

    function test_liquidation_matchesWaitingTradersFirst() public {
        vm.prank(ana);
        book.withdrawMargin(880e6);
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        _moveMarket(-400);
        _open(ben, true, 0.4e18); // waits to buy

        vm.prank(keeper);
        book.liquidate(ana);
        assertEq(_size(ana), 0);
        assertEq(_size(ben), 0.4e18, "ben took 0.4 of it at mid");
        assertEq(book.venueSize(), 0.4e18, "only 0.6 went to RISEx");
        _assertMirrored();
    }

    // ============ A pushed book, a stale order ============

    function test_pushedBook_noMatchAtTheSkewedMid_noOrderThere() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.5e18);
        _open(ben, true, 0.5e18); // waits to buy
        _moveBook(300, false); // the book is 3% over a mark that has not moved

        vm.prank(cy);
        vm.expectPartialRevert(SyntheticQueueBookCore.PriceGate.selector);
        book.open(true, 0.5e18);

        // the keeper cannot be made to rest the queue's order up there
        vm.prank(keeper);
        book.tendOrder();
        (int256 open_,) = _resting();
        assertEq(open_, 0, "no order at a mid outside the gate");

        // and an exit that matches ben does it at mark, not at the pushed mid
        vm.prank(ana);
        book.closeAtMarket(0.5e18, 0);
        assertEq(_size(ben), 0.5e18);
        assertEq(book.positionOf(ben).entryPrice, mark0, "matched at mark");
    }

    /// @dev A known risk, written down as a test: the resting order fills at its own price however far the
    ///      market has run, and margin is only checked when the order is queued.
    function test_knownRisk_staleRestingOrderFillsAtItsOldPrice() public {
        vm.prank(ana);
        book.withdrawMargin(880e6);
        _open(ana, true, 1e18);
        (,,, uint256 price) = book.queueView();
        int256 pool = book.poolValue();

        _moveMarket(-700); // the sweep down fills the book's resting buy on the way, before any tendOrder
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(ana), 1e18);
        assertEq(book.positionOf(ana).entryPrice, price, "filled at the old price");
        assertLt(book.equityOf(ana), 0, "bankrupt on arrival");

        vm.prank(keeper);
        book.liquidate(ana);
        assertLt(book.poolValue(), pool - 20e18, "the pool carries the gap past her margin");
        assertEq(book.venueSize(), 0);
        _assertMirrored();
    }

    function test_cancelledOrdersDoNotPileUp() public {
        _open(dee, true, 0.5e18);
        for (uint256 i; i < 5; ++i) {
            _open(ana, true, 0.5e18);
            vm.prank(ana);
            book.cancelQueued();
        }
        // dee is still first and alone: a full fill settles her without walking anything else
        _hitResting(0.5e18);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(dee), 0.5e18);
        _assertMirrored();
    }

    // ============ The short side, and the edges the review asked for ============

    function test_shortSide_restsAboveMid_profitsWhenPriceFalls_paysTheFee() public {
        (uint256 bid, uint256 ask) = _bbo();
        _open(ben, false, 0.5e18);
        (int256 open_, uint256 tick) = _resting();
        assertEq(open_, -0.5e18, "resting sell");
        assertEq(tick, (bid + ask + 1) / 2, "a sell rounds the mid up");
        _hitResting(0.5e18);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(ben), -0.5e18);
        assertEq(book.venueSize(), -0.5e18);
        uint256 entry = book.positionOf(ben).entryPrice;
        assertEq(entry, tick * TICK);
        int256 pool = book.poolValue();

        _moveMarket(-200);
        assertApproxEqAbs(book.poolValue(), pool, 0.05e18, "hedged on the short side too");
        uint256 before = book.positionOf(ben).collateral;
        vm.prank(ben);
        book.closeAtMarket(0.5e18, type(uint256).max);

        assertEq(_size(ben), 0);
        assertEq(book.venueSize(), 0);
        uint256 gain = book.positionOf(ben).collateral - before;
        // about 2% of 0.5 ETH, less the spread, the taker fee and the 2% win fee
        assertApproxEqRel(gain, 0.5e18 * entry / 1e18 * 200 / 10_000 * 98 / 100, 0.05e18);
        assertGt(book.poolValue(), pool, "the win fee went to the pool");
        _assertMirrored();
    }

    function test_closeAtMarket_worstPriceIsTheAveragePriceReceived() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.5e18);
        vm.prank(keeper);
        book.tendOrder();
        (uint256 bid,) = _bbo();

        // she cannot get more than the best bid, so asking for it is refused
        vm.prank(ana);
        vm.expectPartialRevert(SyntheticQueueBookCore.Slippage.selector);
        book.closeAtMarket(0.5e18, bid * TICK);
        // a few basis points under the bid covers the taker fee
        vm.prank(ana);
        book.closeAtMarket(0.5e18, bid * TICK * 9_990 / 10_000);
        assertEq(_size(ana), 0);
    }

    function test_liquidation_removesTheTradersWaitingOrder() public {
        vm.prank(ana);
        book.withdrawMargin(880e6);
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(ana);
        book.close(0.5e18); // waits to sell half while still healthy
        (int256 waiting,) = book.orderOf(ana);
        assertEq(waiting, -0.5e18);

        _moveMarket(-400);
        vm.prank(keeper);
        book.liquidate(ana);
        assertEq(_size(ana), 0);
        (waiting,) = book.orderOf(ana);
        assertEq(waiting, 0, "her waiting close is gone");
        (int8 side,,,) = book.queueView();
        assertEq(side, 0);
        assertEq(book.venueSize(), 0);
        _assertMirrored();
    }

    // ============ Liquidation through the queue ============

    /// @dev A long of `size` on about 1/17 margin, filled on RISEx
    function _thinLong(address who, uint256 size) internal {
        vm.prank(who);
        book.withdrawMargin(1_000e6 - 120e6 * size / 1e18);
        _open(who, true, size);
        _hitResting(size);
        vm.prank(keeper);
        book.tendOrder();
    }

    function test_liquidateToQueue_noSaleOnVenue_goesAheadOfTheQueue() public {
        _thinLong(ana, 1e18);
        _moveMarket(-400);
        _open(cy, false, 0.3e18); // waits to sell, ahead of nothing yet
        int256 venueBefore = book.venueSize();

        vm.expectEmit(true, true, false, true);
        emit SyntheticQueueBookCore.LiquidationQueued(ana, keeper, -1e18);
        vm.prank(keeper);
        uint256 reward = book.liquidateToQueue(ana);

        assertEq(reward, 0, "nothing matched, so nothing was paid");
        assertEq(_size(ana), 1e18, "still open until someone takes it");
        assertEq(book.venueSize(), venueBefore, "no order went to RISEx");
        (int256 waiting,) = book.orderOf(ana);
        assertEq(waiting, -1e18);
        (int8 side, uint256 total,,) = book.queueView();
        assertEq(side, -1);
        assertEq(total, 1.3e18, "one resting sell for her and cy together");
        _assertMirrored();

        // RISEx takes 1 ETH of the resting sell: all of it is hers, though cy was waiting first
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(ana), 0, "the liquidation filled first");
        assertEq(_size(cy), 0, "cy still waits");
        (waiting,) = book.orderOf(cy);
        assertEq(waiting, -0.3e18);
        _assertMirrored();
    }

    function test_liquidateToQueue_matchesWaitingTradersFirst_paysTheRewardOnThatPart() public {
        _thinLong(ana, 1e18);
        _moveMarket(-400);
        _open(ben, true, 0.4e18); // waits to buy

        vm.prank(keeper);
        uint256 reward = book.liquidateToQueue(ana);

        assertEq(_size(ben), 0.4e18, "ben took 0.4 at mid");
        assertEq(_size(ana), 0.6e18);
        assertGt(reward, 0);
        assertEq(book.positionOf(keeper).collateral, reward);
        assertEq(book.venueSize(), 1e18, "RISEx was not touched");
        (int256 waiting,) = book.orderOf(ana);
        assertEq(waiting, -0.6e18, "the rest waits to sell");
        _assertMirrored();
    }

    function test_liquidateToQueue_traderCannotCancelIt_marketRouteCanFinishIt() public {
        _thinLong(ana, 1e18);
        _moveMarket(-400);
        vm.prank(keeper);
        book.liquidateToQueue(ana);

        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.MustLiquidate.selector);
        book.cancelQueued();
        // it is already first in the queue: a second call has nothing to do
        vm.prank(keeper);
        vm.expectRevert(SyntheticQueueBookCore.OrderPending.selector);
        book.liquidateToQueue(ana);

        vm.prank(keeper);
        book.liquidate(ana);
        assertEq(_size(ana), 0, "sold on RISEx");
        assertEq(book.venueSize(), 0);
        (int8 side,,,) = book.queueView();
        assertEq(side, 0, "her queued close went with it");
        _assertMirrored();
    }

    function test_liquidateToQueue_backAboveMaintenance_traderMayCancel() public {
        _thinLong(ana, 1e18);
        _moveMarket(-400);
        vm.prank(keeper);
        book.liquidateToQueue(ana);

        _margin(ana, 500e6);
        vm.prank(ana);
        book.cancelQueued();
        assertEq(_size(ana), 1e18);
        (int256 waiting,) = book.orderOf(ana);
        assertEq(waiting, 0);
        _assertMirrored();
    }

    /// @dev Each liquidation takes the free slot before the head of the queue. With none left the entries move
    ///      up one, and every waiting trader's order must still be found.
    function test_liquidateToQueue_severalAtOnce_everyOrderStillFound() public {
        address eve = makeAddr("eve");
        _margin(eve, 1_000e6);
        _thinLong(ana, 0.4e18);
        _thinLong(ben, 0.4e18);
        _thinLong(dee, 0.4e18);
        _thinLong(eve, 0.4e18);
        _moveMarket(-500);
        _open(cy, false, 0.3e18);

        // three spent slots sit before cy's order; the fourth liquidation finds none and moves the entries up
        vm.startPrank(keeper);
        book.liquidateToQueue(ana);
        book.liquidateToQueue(ben);
        book.liquidateToQueue(dee);
        book.liquidateToQueue(eve);
        vm.stopPrank();

        (, uint256 total,,) = book.queueView();
        assertEq(total, 1.9e18);
        (int256 waiting,) = book.orderOf(cy);
        assertEq(waiting, -0.3e18);
        (waiting,) = book.orderOf(ana);
        assertEq(waiting, -0.4e18);
        _assertMirrored();

        // the latest liquidation is first, cy is last
        _hitResting(0.4e18);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(eve), 0);
        assertEq(_size(dee), 0.4e18);
        _hitResting(1.2e18);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(dee), 0);
        assertEq(_size(ben), 0);
        assertEq(_size(ana), 0);
        assertEq(_size(cy), 0);
        (waiting,) = book.orderOf(cy);
        assertEq(waiting, -0.3e18, "cy is the only one left waiting");
        _hitResting(0.3e18);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(cy), -0.3e18);
        _assertMirrored();
    }

    function test_liquidateToQueue_refusals() public {
        _thinLong(ana, 1e18);
        vm.prank(keeper);
        vm.expectRevert(SyntheticQueueBookCore.NotLiquidatable.selector);
        book.liquidateToQueue(ana);
        _moveMarket(-400);
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.SelfLiquidation.selector);
        book.liquidateToQueue(ana);
    }

    /// @dev RISEx refuses a new order under 0.1 ETH, but takes one that only reduces the account's position.
    ///      So dust can be sold at market while the book's RISEx position covers it, and cannot rest in the queue.
    function test_dustPosition_closesAtMarket_butCannotRest() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.45e18);
        vm.prank(ana);
        book.cancelQueued();
        vm.prank(ana);
        book.closeAtMarket(0.4e18, 0);
        assertEq(_size(ana), 0.05e18, "dust left by a partial fill and a partial close");

        // through the queue it has no resting order: it waits for a buyer
        vm.prank(ana);
        book.close(0.05e18);
        (int256 open_,) = _resting();
        assertEq(open_, 0, "too small to rest on RISEx");
        vm.prank(ana);
        book.cancelQueued();

        // at market it goes, because the sale only reduces the book's RISEx long
        vm.prank(ana);
        book.closeAtMarket(0.05e18, 0);
        assertEq(_size(ana), 0);
        assertEq(book.venueSize(), 0);
        _assertMirrored();
    }

    function test_lpShares_pricedAfterTheFillIsSettled() public {
        _open(ana, true, 1e18);
        _hitResting(1e18);
        // mark jumps 0.9% with the fill still unsettled: the unsettled view of the pool is off by her PnL
        mockPrices(index0, mark0 * 1_009 / 1_000);
        int256 unsettledView = book.poolValue();
        _fund(cy, 5_000e6);
        vm.prank(cy);
        uint256 minted = book.addLiquidity(5_000e6);
        int256 settled = book.poolValue() - 5_000e18;
        assertGt(unsettledView - settled, 15e18, "the two views differ by about 18 USDC here");
        // 10,000 shares over the settled pool, not the unsettled one
        assertApproxEqRel(minted, 5_000e18 * 10_000e18 / uint256(settled), 0.00001e18);
    }

    // ============ Order expiry: the backstop for a keeper that has stopped ============

    function _setTtl(uint16 units) internal {
        vm.prank(DEPLOYER);
        book.setRestingTtl(units);
    }

    function _passTime(uint256 secs) internal {
        vm.warp(block.timestamp + secs);
        vm.roll(block.number + secs);
    }

    function test_restingTtl_offByDefault_onlyOwnerSetsIt() public {
        assertEq(book.restingTtlUnits(), 0);
        _open(ana, true, 0.5e18);
        assertEq(book.restingExpiresAt(), 0, "rests until cancelled");

        vm.prank(ana);
        vm.expectRevert("Ownable: caller is not the owner");
        book.setRestingTtl(1);
        vm.prank(DEPLOYER);
        vm.expectRevert(SyntheticQueueBookCore.BadParams.selector);
        book.setRestingTtl(289);
    }

    function test_restingTtl_expiresOnTheClockBoundary_andCannotFillAfter() public {
        _setTtl(1);
        _open(ana, true, 0.5e18);
        uint256 expiry = book.restingExpiresAt();
        assertEq(expiry, (block.timestamp / 300 + 1) * 300, "the next 5-minute boundary");

        // RISEx's own boundary sat 3 seconds after the round time on testnet, so test a few seconds either side
        uint256 snap = vm.snapshotState();
        vm.warp(expiry - 5);
        _hitResting(0.2e18);
        assertEq(book.venueSize(), 0.2e18, "alive until the boundary");
        vm.revertToState(snap);

        vm.warp(expiry + 10);
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH_MARKET, address(book)), 1, "still listed");
        _hitResting(0.2e18);
        assertEq(book.venueSize(), 0, "an expired order cannot fill");
        assertEq(_size(ana), 0);
        (, uint256 waiting,,) = book.queueView();
        assertEq(waiting, 0.5e18, "she still waits");
    }

    function test_restingTtl_keeperStopped_staleOrderIsGoneWithinTheLimit() public {
        vm.prank(ana);
        book.withdrawMargin(880e6);
        _setTtl(2);
        _open(ana, true, 1e18);
        int256 pool = book.poolValue();
        uint256 expiry = book.restingExpiresAt();
        assertEq(expiry, (block.timestamp / 300 + 2) * 300, "the second boundary: 5 to 10 minutes");

        // nobody tends. Past the expiry the market falls 7% and sweeps the book: her order is not there to fill
        vm.warp(expiry + 10);
        _moveMarket(-700);
        assertEq(book.venueSize(), 0, "the stale buy did not fill");
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(ana), 0);
        assertApproxEqAbs(book.poolValue(), pool, 0.01e18, "the pool lost nothing");
        _assertMirrored();
    }

    function test_restingTtl_tendReplacesAnExpiredOrder_andExtendsALiveOne() public {
        _setTtl(2);
        _open(ana, true, 0.5e18);
        uint256 expiry = book.restingExpiresAt();

        // a live order tended after the first boundary gets a later expiry: with a keeper it never lapses
        _passTime(300);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(book.restingExpiresAt(), expiry + 300);

        // left alone past its expiry it is still listed; tending cancels it and places a fresh one that fills
        vm.warp(book.restingExpiresAt() + 5);
        vm.prank(keeper);
        book.tendOrder();
        assertGt(book.restingExpiresAt(), block.timestamp);
        (int256 open_,) = _resting();
        assertEq(open_, 0.5e18);
        _hitResting(0.5e18);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(ana), 0.5e18);
        assertEq(book.restingExpiresAt(), 0, "no order, no expiry");
        _assertMirrored();
    }

    function test_restingTtl_tradersCanStillOpenAndCancelAroundAnExpiredOrder() public {
        _setTtl(1);
        _open(ana, true, 0.5e18);
        vm.warp(book.restingExpiresAt() + 30);

        _open(ben, true, 0.3e18); // cancels the expired order and places one for both
        (int256 open_,) = _resting();
        assertEq(open_, 0.8e18);
        assertGt(book.restingExpiresAt(), block.timestamp);
        vm.warp(book.restingExpiresAt() + 30);
        vm.prank(ana);
        book.cancelQueued();
        (open_,) = _resting();
        assertEq(open_, 0.3e18);
        _open(cy, false, 0.3e18); // matches ben in the queue
        assertEq(_size(ben), 0.3e18);
        assertEq(_size(cy), -0.3e18);
        _assertMirrored();
    }

    // ============ Refusals ============

    function test_refusals() public {
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.BadSize.selector);
        book.open(true, 0.05e18); // under the venue minimum
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.BadSize.selector);
        book.open(true, 0.5e18 + 1);
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.InsufficientMargin.selector);
        book.open(true, 15e18); // about 31k notional on 1,000 of margin
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.BadSize.selector);
        book.close(0.1e18); // nothing to close

        _open(ana, true, 0.5e18);
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.OrderPending.selector);
        book.open(true, 0.5e18);

        // mid and mark too far apart
        mockPrices(index0, mark0 * 102 / 100);
        vm.prank(ben);
        vm.expectPartialRevert(SyntheticQueueBookCore.PriceGate.selector);
        book.open(true, 0.5e18);
        mockPrices(index0, mark0);

        SyntheticQueueBookCore.Params memory p = _params();
        p.opensPaused = true;
        vm.prank(DEPLOYER);
        book.setParams(p);
        vm.prank(ben);
        vm.expectRevert(SyntheticQueueBookCore.OpensPaused.selector);
        book.open(true, 0.5e18);
        p.opensPaused = false;
        p.maxLongOI = 0.6e18;
        vm.prank(DEPLOYER);
        book.setParams(p);
        vm.prank(ben);
        vm.expectRevert(SyntheticQueueBookCore.OICap.selector);
        book.open(true, 0.2e18); // 0.5 already queued
    }

    /// @dev Exits tolerate a refused cancel or order, so a gas estimator could settle on the amount of gas that
    ///      starves the inner call and silently skips it. Whatever gas a caller sends, a transaction that goes
    ///      through must have done the whole job.
    function test_gas_noAmountOfGasLeavesTheOrderRestingAfterALeave() public {
        _open(dee, true, 0.5e18);
        _open(ana, true, 0.5e18);
        uint256 succeeded;
        for (uint256 g = 120_000; g <= 1_500_000; g += 20_000) {
            uint256 snap = vm.snapshotState();
            vm.prank(ana);
            try book.cancelQueued{gas: g}() {
                ++succeeded;
                (int256 open_,) = _resting();
                assertEq(open_, 0.5e18, "left with less gas than the cancel and re-place need");
                (int256 waiting,) = book.orderOf(ana);
                assertEq(waiting, 0);
            } catch {}
            vm.revertToState(snap);
        }
        assertGt(succeeded, 0, "enough gas does go through");
    }

    function test_gas_noAmountOfGasLeavesAMarketCloseHalfDone() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.5e18);
        _open(ben, true, 0.3e18); // waits to buy: the close cancels his resting order, matches him, sells the rest
        uint256 succeeded;
        for (uint256 g = 200_000; g <= 2_500_000; g += 50_000) {
            uint256 snap = vm.snapshotState();
            vm.prank(ana);
            try book.closeAtMarket{gas: g}(0.5e18, 0) {
                ++succeeded;
                // 0.3 goes to ben, who was waiting to buy; the other 0.2 is sold on RISEx. Never one without the other.
                assertEq(_size(ana), 0, "closed in full");
                assertEq(_size(ben), 0.3e18);
                assertEq(book.venueSize(), 0.3e18);
                _assertMirrored();
            } catch {}
            vm.revertToState(snap);
        }
        assertGt(succeeded, 0, "enough gas does go through");
    }

    function test_params_gateMustFitInsideTheMarginCushion() public {
        // at 20x with 2.5% maintenance a trader has 2.5% between initial margin and liquidation; a queue match at
        // a mid 3% from mark could put a waiting trader straight into liquidation, so such a gate is refused
        SyntheticQueueBookCore.Params memory p = _params();
        p.maxMidMarkBps = 300;
        vm.prank(DEPLOYER);
        vm.expectRevert(SyntheticQueueBookCore.BadParams.selector);
        book.setParams(p);
        p.maxMidMarkBps = 249;
        vm.prank(DEPLOYER);
        book.setParams(p);
        p.maxLeverage = 10;
        p.maintenanceBps = 500;
        p.maxMidMarkBps = 150;
        vm.prank(DEPLOYER);
        book.setParams(p);
    }

    function test_withdrawMargin_countsTheQueuedOrder() public {
        _open(ana, true, 5e18); // needs about 516 of margin
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.InsufficientMargin.selector);
        book.withdrawMargin(600e6);
        vm.prank(ana);
        book.withdrawMargin(400e6);
    }

    // ============ Fee on order size ============

    function _setTradeFee(uint16 bps) internal {
        vm.prank(DEPLOYER);
        book.setTradeFee(bps);
    }

    function test_tradeFee_offByDefault_ownerSetsIt_upToOnePercent() public {
        assertEq(book.tradeFeeBps(), 0);
        vm.prank(ana);
        vm.expectRevert("Ownable: caller is not the owner");
        book.setTradeFee(5);
        vm.prank(DEPLOYER);
        vm.expectRevert(SyntheticQueueBookCore.BadParams.selector);
        book.setTradeFee(101);
        _setTradeFee(100);
        assertEq(book.tradeFeeBps(), 100);
    }

    function test_tradeFee_fixedShareOfOrderValue_onOpenAndOnClose_goesToThePool() public {
        _setTradeFee(10);
        int256 pool = book.poolValue();
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        uint256 entry = book.positionOf(ana).entryPrice;
        uint256 openFee = entry * 10 / 10_000; // 0.1% of 1 ETH at the fill price
        assertEq(book.positionOf(ana).collateral, 1_000e18 - openFee, "the open pays 0.1% of its value");
        // the pool also keeps RISEx's maker rebate on the resting fill, a few cents
        assertApproxEqAbs(book.poolValue(), pool + int256(openFee), 0.5e18, "the fee is the pool's");

        vm.prank(ana);
        book.close(1e18);
        (,,, uint256 exit) = book.queueView();
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        uint256 closeFee = exit * 10 / 10_000;
        int256 realized = int256(exit) - int256(entry);
        int256 win = realized > 0 ? realized * 200 / 10_000 : int256(0);
        assertEq(
            int256(book.positionOf(ana).collateral),
            1_000e18 - int256(openFee) + realized - win - int256(closeFee),
            "the close pays 0.1% of its value too, win or lose"
        );
        assertApproxEqAbs(book.poolValue(), pool + int256(openFee + closeFee) + win, 0.5e18);
        _assertMirrored();
    }

    function test_tradeFee_queueMatch_bothTradersPay() public {
        _setTradeFee(10);
        _open(ana, true, 1e18);
        _open(ben, false, 1e18); // matches ana at mid, nothing goes to RISEx
        uint256 fee = book.positionOf(ben).entryPrice * 10 / 10_000;
        assertEq(book.positionOf(ana).entryPrice, book.positionOf(ben).entryPrice);
        assertGt(fee, 1.5e18);
        assertEq(book.positionOf(ana).collateral, 1_000e18 - fee);
        assertEq(book.positionOf(ben).collateral, 1_000e18 - fee);
        _assertMirrored();
    }

    function test_tradeFee_openNeedsTheFeeOnTopOfInitialMargin() public {
        _setTradeFee(100); // 1%
        uint256 mark = markPrice();
        uint256 initial = mark / 20; // 1 ETH at 20x
        uint256 fee = mark / 100;
        vm.prank(ana);
        book.withdrawMargin(1_000e6 - (initial + fee / 2) / 1e12); // initial margin and half the fee
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.InsufficientMargin.selector);
        book.open(true, 1e18);

        _margin(ana, fee / 1e12); // now margin and the whole fee, with a little over
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        assertFalse(book.isLiquidatable(ana), "the fee came out of what was set aside for it");
        assertGe(book.positionOf(ana).collateral, initial * 99 / 100);
    }

    function test_tradeFee_liquidation_feeOnlyFromWhatIsLeft() public {
        _setTradeFee(100);
        vm.prank(ana);
        book.withdrawMargin(860e6); // 140 left: margin for 1 ETH at 20x plus the 1% fee
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        uint256 left = book.positionOf(ana).collateral; // about 121 after the fee on the open

        _moveMarket(-800); // loses about 150: more than she has
        (, uint256 collateralBefore,,,) = book.totals();
        vm.prank(keeper);
        uint256 reward = book.liquidate(ana);
        (, uint256 collateralAfter,,,) = book.totals();

        assertEq(_size(ana), 0);
        assertEq(book.positionOf(ana).collateral, 0, "nothing left to take a fee from");
        assertEq(reward, 0);
        assertEq(collateralBefore - collateralAfter, left, "only her margin left the traders' side");
        _assertMirrored();
    }

    function test_tradeFee_liquidation_rewardComesBeforeTheFee() public {
        _setTradeFee(10);
        vm.prank(ana);
        book.withdrawMargin(880e6); // 120 left
        _open(ana, true, 1e18);
        _hitResting(1e18);
        vm.prank(keeper);
        book.tendOrder();
        uint256 left = book.positionOf(ana).collateral; // about 118 after the fee on the open

        _moveMarket(-400); // loses about 82: about 36 of equity, under the 44 of maintenance
        assertTrue(book.isLiquidatable(ana));
        (, uint256 collateralBefore,,,) = book.totals();
        vm.prank(keeper);
        uint256 reward = book.liquidate(ana);
        (, uint256 collateralAfter,,,) = book.totals();

        assertGt(reward, 8e18, "the full reward, 0.5% of the sale");
        assertEq(book.positionOf(keeper).collateral, reward);
        uint256 hers = book.positionOf(ana).collateral;
        assertGt(hers, 0, "0.1% of the sale is under 2: it fits in what the reward left");
        // what left the traders' side is her loss and the fee; the reward only moved to the liquidator
        assertEq(collateralBefore - collateralAfter, left - hers - reward);
        assertGt(left - hers - reward, 70e18 + 1.7e18, "loss plus the 0.1% fee");
        _assertMirrored();
    }

    // ============ Liquidity ============

    function test_lpShares_followPoolValue_andSettleFirst() public {
        _open(ana, true, 1e18);
        _hitResting(1e18);
        // an LP joins before anyone has settled the fill: shares are still priced on the settled pool
        _fund(cy, 5_000e6);
        vm.prank(cy);
        uint256 minted = book.addLiquidity(5_000e6);
        assertEq(_size(ana), 1e18, "adding liquidity settled the fill");
        assertApproxEqRel(minted, 5_000e18, 0.001e18);
        vm.prank(cy);
        uint256 out = book.removeLiquidity(minted);
        assertApproxEqAbs(out, 5_000e6, 1e6);
        _assertMirrored();
    }

    // ============ The invariants under a random sequence ============

    function testFuzz_netAlwaysEqualsVenue(uint256 seed) public {
        address[4] memory who = [ana, ben, cy, dee];
        for (uint256 i; i < 12; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            address t = who[seed % 4];
            uint256 action = (seed >> 8) % 6;
            uint256 size = (1 + (seed >> 16) % 8) * 0.1e18;
            (int8 side, uint256 waiting,,) = book.queueView();
            int256 held = _size(t);
            (int256 queued, int256 unsettledFill) = book.orderOf(t);
            // a fill RISEx made that nobody has settled is already this trader's position
            bool idle = queued == 0 && unsettledFill == 0;
            if (action <= 1 && idle && held == 0) {
                _open(t, action == 0, size);
            } else if (action == 2 && waiting >= 0.1e18) {
                uint256 hit = waiting < size ? waiting : size;
                venue.place(side < 0, hit / STEP, _restingTick(), false);
            } else if (action == 3 && queued != 0) {
                vm.prank(t);
                book.cancelQueued();
            } else if (action == 4 && held != 0 && idle) {
                vm.prank(t);
                book.close(_abs(held));
            } else if (action == 5 && held != 0 && idle && _abs(held) >= 0.1e18) {
                vm.prank(t);
                book.closeAtMarket(_abs(held), held > 0 ? 0 : type(uint256).max);
            } else {
                vm.prank(keeper);
                book.tendOrder();
            }
            _assertMirrored();
        }
        // settle, cancel what waits and close what is open: nothing is left anywhere and the pool is whole
        vm.prank(keeper);
        book.tendOrder();
        for (uint256 i; i < 4; ++i) {
            (int256 queued,) = book.orderOf(who[i]);
            if (queued != 0) {
                vm.prank(who[i]);
                book.cancelQueued();
            }
            int256 held = _size(who[i]);
            if (_abs(held) >= 0.1e18) {
                vm.prank(who[i]);
                book.closeAtMarket(_abs(held), held > 0 ? 0 : type(uint256).max);
            }
            assertEq(_size(who[i]), 0, "position left open");
        }
        assertEq(_net(), 0);
        assertEq(book.venueSize(), 0);
        assertGe(book.poolValue(), 10_000e18 - 0.01e18, "the pool paid for nothing");
        _assertMirrored();
    }

    function _restingTick() internal view returns (uint256) {
        (,,, uint256 price) = book.queueView();
        return price / TICK;
    }

    function _abs(int256 x) internal pure returns (uint256) {
        return x >= 0 ? uint256(x) : uint256(-x);
    }
}
