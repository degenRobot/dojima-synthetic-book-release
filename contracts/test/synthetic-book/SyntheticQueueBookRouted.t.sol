// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {SyntheticQueueBookTest} from "./SyntheticQueueBook.t.sol";
import {SyntheticQueueBook} from "../../src/synthetic-book/SyntheticQueueBook.sol";
import {SyntheticQueueBookCore} from "../../src/synthetic-book/SyntheticQueueBookCore.sol";
import {SyntheticQueueBookRouted} from "../../src/synthetic-book/SyntheticQueueBookRouted.sol";
import {BookOrderRouter} from "../../src/synthetic-book/BookOrderRouter.sol";
import {RisexOrderLib} from "../../src/core/libraries/RisexOrderLib.sol";
import {IPerpsManager} from "../../src/core/interfaces/IPerpsManager.sol";

/// @notice The whole queue book suite again, for a book that holds no RISEx role and routes every order through
///         another book that does. Same market, same assertions: routing must change nothing a trader can see.
contract SyntheticQueueBookRoutedTest is SyntheticQueueBookTest {
    SyntheticQueueBook host;

    function _deployBook() internal override returns (address) {
        // the role holder: a book for another market, used here only as the router
        SyntheticQueueBook hostImpl =
            new SyntheticQueueBook(PERPS_MANAGER, COLLATERAL_MANAGER, RISEX_ORACLE, USDC, 1, ROUTER);
        host = SyntheticQueueBook(
            address(
                new ERC1967Proxy(
                    address(hostImpl), abi.encodeCall(SyntheticQueueBookCore.initialize, (DEPLOYER, _params()))
                )
            )
        );
        grantOrderRole(address(host));

        SyntheticQueueBookRouted impl = new SyntheticQueueBookRouted(
            PERPS_MANAGER, COLLATERAL_MANAGER, RISEX_ORACLE, USDC, ETH_MARKET, address(host)
        );
        address child = address(
            new ERC1967Proxy(address(impl), abi.encodeCall(SyntheticQueueBookCore.initialize, (DEPLOYER, _params())))
        );
        vm.prank(DEPLOYER);
        host.setChildBook(child, true);
        return child;
    }

    // ============ The router itself ============

    function test_router_onlyOwnerRegistersBooks() public {
        vm.prank(ana);
        vm.expectRevert("Ownable: caller is not the owner");
        host.setChildBook(ana, true);
        assertTrue(host.isChildBook(address(book)));
        assertFalse(host.isChildBook(ana));
    }

    function test_router_refusesAnyoneWhoIsNotARegisteredBook() public {
        uint88 data = RisexOrderLib.encode(
            RisexOrderLib.Order({
                marketId: ETH_MARKET,
                sizeSteps: 100,
                priceTicks: 100_000,
                sell: false,
                reduceOnly: false,
                postOnly: true,
                orderType: 1,
                timeInForce: 0
            })
        );
        vm.prank(ana);
        vm.expectRevert(abi.encodeWithSelector(BookOrderRouter.NotChildBook.selector, ana));
        host.routePlace(data, 0);
        vm.prank(ana);
        vm.expectRevert(abi.encodeWithSelector(BookOrderRouter.NotChildBook.selector, ana));
        host.routeCancel(ETH_MARKET, 1);
    }

    function test_router_removedBookCanNoLongerPlace_butTradersCanStillLeave() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.5e18);
        vm.prank(DEPLOYER);
        host.setChildBook(address(book), false);

        vm.prank(ben);
        vm.expectRevert(abi.encodeWithSelector(BookOrderRouter.NotChildBook.selector, address(book)));
        book.open(true, 0.5e18);

        // settlement and margin need no order; a market close needs one and finds nothing filled
        vm.prank(keeper);
        book.tendOrder();
        assertEq(_size(ana), 0.5e18);
        vm.prank(ana);
        vm.expectRevert(SyntheticQueueBookCore.NothingFilled.selector);
        book.closeAtMarket(0.5e18, 0);

        vm.prank(DEPLOYER);
        host.setChildBook(address(book), true);
        vm.prank(ana);
        book.closeAtMarket(0.5e18, 0);
        assertEq(_size(ana), 0);
        assertEq(book.venueSize(), 0);
    }

    function test_router_bookSignsNothingOutsideARoutedCall() public view {
        SyntheticQueueBookRouted child = SyntheticQueueBookRouted(address(book));
        assertEq(host.approvedDigest(address(book)), bytes32(0));
        assertEq(child.isValidSignature(bytes32(0), ""), bytes4(0xffffffff));
        assertEq(child.isValidSignature(keccak256("anything"), ""), bytes4(0xffffffff));
    }

    function test_router_theHostsOwnAccountIsNeverTouched() public {
        _open(ana, true, 0.5e18);
        _hitResting(0.5e18);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(book.venueSize(), 0.5e18, "the position is the routed book's");
        assertEq(host.venueSize(), 0, "not the router's");
    }

    /// @dev The router refusing a cancel (un-registered, role lost, broken) must not trap a trader in the queue
    function test_router_refusedCancel_doesNotStopATraderLeaving_andNeverLeavesTwoOrders() public {
        _open(ana, true, 0.5e18);
        (,,, uint256 price) = book.queueView();
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH_MARKET, address(book)), 1);
        vm.mockCallRevert(address(host), abi.encodeWithSelector(host.routeCancel.selector), "refused");

        // an open is strict: it needs the old order gone, so it reverts and changes nothing
        vm.prank(ben);
        vm.expectRevert();
        book.open(true, 0.5e18);

        // she can still leave the queue; the order she left behind stays the only one
        vm.prank(ana);
        book.cancelQueued();
        (int8 side, uint256 waiting,,) = book.queueView();
        assertEq(side, 0);
        assertEq(waiting, 0);
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH_MARKET, address(book)), 1, "stuck, not doubled");

        // if RISEx fills the stuck order, nobody is waiting for it: the book reports it and keeps its ledger straight
        venue.place(false, 0.2e18 / STEP, price / TICK, false);
        vm.clearMockedCalls();
        mockPrices(index0, mark0);
        vm.prank(keeper);
        book.tendOrder();
        assertEq(
            IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH_MARKET, address(book)),
            0,
            "cancelled once the router answers"
        );
        assertEq(_size(ana), 0);
        assertEq(_net(), 0);
        assertEq(book.venueSize(), 0.2e18, "the pool carries what filled with nobody waiting");

        // the owner sells the stray position; from then on the book is flat again
        vm.prank(ana);
        vm.expectRevert("Ownable: caller is not the owner");
        book.flattenToNet();
        vm.prank(DEPLOYER);
        book.flattenToNet();
        assertEq(book.venueSize(), 0);
        assertEq(_net(), 0);
        _assertMirrored();
    }
}
