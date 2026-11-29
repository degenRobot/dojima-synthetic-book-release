// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TestnetSetup} from "./TestnetSetup.sol";
import {IPerpsManager} from "../../src/core/interfaces/IPerpsManager.sol";
import {ICollateralManager} from "../../src/core/interfaces/ICollateralManager.sol";

/// @notice A contract that is its own RISEx account and calls PerpsManager directly (no router, no permit, no key)
contract SelfAccountProbe {
    address constant PM = 0x6B3cb699940a1A1814c71b8260a01eaC86f26572;
    address constant CM = 0x12a62F302E2083bB75D28a4087367580741ad000;
    address constant USDC = 0x8c49BaEeC2Ea2356598Ef33eA5dd52267643E677;

    function fund(uint256 amount) external {
        IERC20(USDC).transferFrom(msg.sender, address(this), amount);
        IERC20(USDC).approve(CM, amount);
        ICollateralManager(CM).deposit(address(this), USDC, amount);
    }

    function withdraw(uint256 amount) external {
        ICollateralManager(CM).withdraw(msg.sender, USDC, amount);
    }

    function place(IPerpsManager.PlaceOrderParams calldata p)
        external
        returns (uint56 id, int128 before, int128 after_, uint256 gasUsed)
    {
        before = IPerpsManager(PM).getPosition(p.marketId, address(this)).size;
        uint256 g = gasleft();
        id = IPerpsManager(PM).placeOrder(p);
        gasUsed = g - gasleft();
        after_ = IPerpsManager(PM).getPosition(p.marketId, address(this)).size;
    }

    function cancel(uint16 market, uint40 orderId) external {
        IPerpsManager(PM).cancelOrder(IPerpsManager.CancelOrderParams(market, orderId));
    }
}

/// @notice Step 1 of experiment 2: what a role-14 contract can do on RISE testnet. Fork only.
contract PreWalkTest is TestnetSetup {
    SelfAccountProbe probe;
    uint32 steps;

    function setUp() public {
        _forkTestnet();
        probe = new SelfAccountProbe();
        dealUsdc(address(this), 1_000e6);
        IERC20(USDC).approve(address(probe), 1_000e6);
        probe.fund(1_000e6);
        steps = ethConfig().minOrderStep; // 0.1 ETH
    }

    function _p(IPerpsManager.OrderSide side, uint256 priceBpsFromMark, bool up, IPerpsManager.OrderType t,
        IPerpsManager.TimeInForce tif, bool postOnly, bool reduceOnly) internal view returns (IPerpsManager.PlaceOrderParams memory) {
        uint256 m = markPrice();
        uint256 px = up ? m * (10_000 + priceBpsFromMark) / 10_000 : m * (10_000 - priceBpsFromMark) / 10_000;
        return IPerpsManager.PlaceOrderParams({
            marketId: ETH_MARKET, sizeSteps: steps, priceTicks: uint24(px / ethConfig().stepPrice), ttlUnits: 0,
            side: side, stpMode: IPerpsManager.STPMode.ExpireMaker, orderType: t, postOnly: postOnly,
            reduceOnly: reduceOnly, timeInForce: tif, headerVersion: 0, builderId: 0
        });
    }

    function test_facts() public {
        IPerpsManager.PerpsMarketConfig memory c = ethConfig();
        emit log_named_uint("block", block.number);
        emit log_named_uint("mark", markPrice());
        emit log_named_uint("index", indexPrice());
        emit log_named_uint("minOrderStep", c.minOrderStep);
        emit log_named_uint("stepSize", c.stepSize);
        emit log_named_uint("stepPrice", c.stepPrice);
        emit log_named_uint("mmf", c.maintenanceMarginFactor);
        emit log_named_uint("maxLeverage", c.maxLeverage);
        emit log_named_uint("oiLimitSteps", c.oiLimitSteps);
        emit log_named_uint("bandBps", c.matchPriceBandBps);
        emit log_named_int("equity", ICollateralManager(COLLATERAL_MANAGER).getAccountEquity(address(probe)));
        (bool can,) = ITestnetAccessManager2(ACCESS_MANAGER).canCall(address(probe), PERPS_MANAGER, IPerpsManager.placeOrder.selector);
        assertFalse(can);
    }

    function test_withoutRole_reverts() public {
        IPerpsManager.PlaceOrderParams memory p =
            _p(IPerpsManager.OrderSide.Buy, 100, true, IPerpsManager.OrderType.Market, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false);
        (bool ok, bytes memory ret) = address(probe).call(abi.encodeCall(SelfAccountProbe.place, (p)));
        assertFalse(ok);
        emit log_named_bytes("no-role revert", ret);
    }

    /// Limit IOC whose price the book cannot meet: the bound a hedge relies on
    function test_limitIOC_unmeetable() public {
        grantOrderRole(address(probe));
        IPerpsManager.PlaceOrderParams memory p =
            _p(IPerpsManager.OrderSide.Buy, 50, false, IPerpsManager.OrderType.Limit, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false);
        (bool ok, bytes memory ret) = address(probe).call(abi.encodeCall(SelfAccountProbe.place, (p)));
        emit log_named_string("unmeetable limit IOC ok", ok ? "true" : "false");
        if (ok) {
            (,, int128 b,) = abi.decode(ret, (uint56, int128, int128, uint256));
            emit log_named_int("unmeetable limit IOC size", b);
        } else {
            emit log_named_bytes("unmeetable limit IOC revert", ret);
        }
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH_MARKET, address(probe)), 0);
    }

    /// Limit IOC larger than the depth inside its price: partial fill?
    function test_limitIOC_partial() public {
        grantOrderRole(address(probe));
        dealUsdc(address(this), 5_000e6);
        IERC20(USDC).approve(address(probe), 5_000e6);
        probe.fund(5_000e6);
        steps = 20_000; // 20 ETH, well past the top levels
        IPerpsManager.PlaceOrderParams memory p =
            _p(IPerpsManager.OrderSide.Buy, 10, true, IPerpsManager.OrderType.Limit, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false);
        (bool ok, bytes memory ret) = address(probe).call(abi.encodeCall(SelfAccountProbe.place, (p)));
        emit log_named_string("partial ok", ok ? "true" : "false");
        if (ok) {
            (,, int128 b,) = abi.decode(ret, (uint56, int128, int128, uint256));
            emit log_named_int("partial size", b);
        } else {
            emit log_named_bytes("partial revert", ret);
        }
    }

    /// Market IOC with a limit far beyond the band: is the venue band the only bound?
    function test_marketIOC_priceIgnored() public {
        grantOrderRole(address(probe));
        IPerpsManager.PlaceOrderParams memory p =
            _p(IPerpsManager.OrderSide.Buy, 500, false, IPerpsManager.OrderType.Market, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false);
        (bool ok, bytes memory ret) = address(probe).call(abi.encodeCall(SelfAccountProbe.place, (p)));
        emit log_named_string("market 5% under ok", ok ? "true" : "false");
        if (ok) {
            (,, int128 b,) = abi.decode(ret, (uint56, int128, int128, uint256));
            emit log_named_int("market 5% under size", b);
        }
    }

    function test_marketIOC_fillsSynchronously() public {
        grantOrderRole(address(probe));
        vm.prank(makeAddr("anyone"));
        (uint56 id, int128 a, int128 b, uint256 g) = probe.place(
            _p(IPerpsManager.OrderSide.Buy, 100, true, IPerpsManager.OrderType.Market, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false)
        );
        emit log_named_uint("order id", id);
        emit log_named_uint("gas placeOrder market IOC open", g);
        assertEq(a, 0);
        assertEq(b, int128(uint128(steps) * uint128(ethConfig().stepSize)));
        // and close, reduce-only
        (,, int128 c, uint256 g2) = probe.place(
            _p(IPerpsManager.OrderSide.Sell, 100, false, IPerpsManager.OrderType.Market, IPerpsManager.TimeInForce.ImmediateOrCancel, false, true)
        );
        emit log_named_uint("gas placeOrder market IOC close", g2);
        assertEq(c, 0);
        emit log_named_int("equity after round trip", ICollateralManager(COLLATERAL_MANAGER).getAccountEquity(address(probe)));
    }

    function test_sellShort_fillsSynchronously() public {
        grantOrderRole(address(probe));
        (,, int128 b, uint256 g) = probe.place(
            _p(IPerpsManager.OrderSide.Sell, 100, false, IPerpsManager.OrderType.Market, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false)
        );
        emit log_named_uint("gas short open", g);
        assertLt(b, 0);
    }

    function test_limitIOC_crossing_fills() public {
        grantOrderRole(address(probe));
        (,, int128 b,) = probe.place(
            _p(IPerpsManager.OrderSide.Buy, 50, true, IPerpsManager.OrderType.Limit, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false)
        );
        assertGt(b, 0);
    }

    function test_FOK_fills() public {
        grantOrderRole(address(probe));
        (bool ok, bytes memory ret) = address(probe).call(abi.encodeCall(SelfAccountProbe.place,
            (_p(IPerpsManager.OrderSide.Buy, 50, true, IPerpsManager.OrderType.Limit, IPerpsManager.TimeInForce.FillOrKill, false, false))));
        emit log_named_string("FOK ok", ok ? "true" : "false");
        if (ok) {
            (,, int128 b,) = abi.decode(ret, (uint56, int128, int128, uint256));
            emit log_named_int("FOK size", b);
        } else {
            emit log_named_bytes("FOK revert", ret);
        }
    }

    /// An IOC with a limit the book cannot meet: does it revert or return unfilled?
    function test_marketIOC_tightLimit_unfilled() public {
        grantOrderRole(address(probe));
        (bool ok, bytes memory ret) = address(probe).call(abi.encodeCall(SelfAccountProbe.place,
            (_p(IPerpsManager.OrderSide.Buy, 50, false, IPerpsManager.OrderType.Market, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false))));
        emit log_named_string("tight IOC ok", ok ? "true" : "false");
        if (ok) {
            (,, int128 b,) = abi.decode(ret, (uint56, int128, int128, uint256));
            emit log_named_int("tight IOC size", b);
        } else {
            emit log_named_bytes("tight IOC revert", ret);
        }
    }

    function test_restingLimit_isAsync_andCancels() public {
        grantOrderRole(address(probe));
        (uint56 id,, int128 b, uint256 g) = probe.place(
            _p(IPerpsManager.OrderSide.Buy, 200, false, IPerpsManager.OrderType.Limit, IPerpsManager.TimeInForce.GoodTillCancelled, true, false)
        );
        emit log_named_uint("gas resting post-only", g);
        assertEq(b, 0);
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH_MARKET, address(probe)), 1);
        uint40[] memory ids = IPerpsManager(PERPS_MANAGER).getOpenOrders(ETH_MARKET, address(probe), 0, 1);
        emit log_named_uint("placeOrder id", id);
        emit log_named_uint("resting id", ids[0]);
        probe.cancel(ETH_MARKET, ids[0]);
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH_MARKET, address(probe)), 0);
    }

    /// The account can take its money back without any role
    function test_withdraw_noRole() public {
        uint256 w = ICollateralManager(COLLATERAL_MANAGER).getWithdrawableUSDC(address(probe));
        emit log_named_uint("withdrawable (18 dp?)", w);
        probe.withdraw(100e6);
        assertEq(IERC20(USDC).balanceOf(address(this)), 100e6);
    }

    /// Size that fits in the top of the book: 5 ETH at 100 bp
    function test_largerSize_fillAndAvgPrice() public {
        grantOrderRole(address(probe));
        dealUsdc(address(this), 5_000e6);
        IERC20(USDC).approve(address(probe), 5_000e6);
        probe.fund(5_000e6);
        steps = 5_000; // 5 ETH
        (,, int128 b, uint256 g) = probe.place(
            _p(IPerpsManager.OrderSide.Buy, 100, true, IPerpsManager.OrderType.Market, IPerpsManager.TimeInForce.ImmediateOrCancel, false, false)
        );
        emit log_named_int("filled size", b);
        emit log_named_uint("gas 5 ETH", g);
        IPerpsManager.Position memory p = IPerpsManager(PERPS_MANAGER).getPosition(ETH_MARKET, address(probe));
        emit log_named_int("quoteAmount", p.quoteAmount);
        emit log_named_uint("mark", markPrice());
    }
}

interface ITestnetAccessManager2 {
    function canCall(address caller, address target, bytes4 selector) external view returns (bool, uint32);
}
