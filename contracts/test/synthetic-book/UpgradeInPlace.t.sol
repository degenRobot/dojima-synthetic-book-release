// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {SyntheticQueueBook} from "../../src/synthetic-book/SyntheticQueueBook.sol";
import {SyntheticQueueBookCore, IRISExBook} from "../../src/synthetic-book/SyntheticQueueBookCore.sol";
import {SyntheticQueueBookRouted} from "../../src/synthetic-book/SyntheticQueueBookRouted.sol";
import {IPerpsManager} from "../../src/core/interfaces/IPerpsManager.sol";
import {VenueActor} from "./SyntheticQueueBook.t.sol";

interface IProxyAdminQ {
    function upgrade(address proxy, address implementation) external;
    function getProxyImplementation(address proxy) external view returns (address);
    function owner() external view returns (address);
}

interface IAccessManagerQ {
    function hasRole(uint64 roleId, address account) external view returns (bool, uint32);
}

/// @notice The live upgrade, rehearsed on a fork of RISE testnet taken while proxy 2 runs the single-market queue
///         book with real balances and RISEx's order role: proxy 2 becomes the ETH book plus the order router, and
///         a BTC book with its own pool is deployed behind a new proxy and routes through it. No role is granted
///         in this test: everything runs on the role proxy 2 already holds.
contract UpgradeToRouterTest is Test {
    uint256 constant FORK_BLOCK = 59560115;
    address constant PROXY_2 = 0xb070893EC0a416AC72ddD77D226f9513B327B1f1;
    address constant PROXY_ADMIN = 0x515a3B0B71819F7FE72B7C0FeE9A6f789000708C;
    address constant DEPLOYER = 0x8E2f075B24Fd64f3E4d0ccab1ade2646AdA9ABAb;
    address constant PERPS_MANAGER = 0x6B3cb699940a1A1814c71b8260a01eaC86f26572;
    address constant COLLATERAL_MANAGER = 0x12a62F302E2083bB75D28a4087367580741ad000;
    address constant ORACLE = 0xb588f71d964a8cDBFA0B4c2A918ccb659a6EF2eA;
    address constant ROUTER = 0x980b8621b8e03c3F396E1dc34C00B14D84f2a20F;
    address constant ACCESS_MANAGER = 0x1C9909EF68aC870ddb788dcE6955C4AC77A77a4C;
    address constant USDC = 0x8c49BaEeC2Ea2356598Ef33eA5dd52267643E677;
    uint16 constant ETH = 2;
    uint16 constant BTC = 1;
    uint256 constant BTC_STEP = 1e12; // 0.000001 BTC
    uint256 constant BTC_TICK = 1e17; // 0.1 USD

    SyntheticQueueBook eth = SyntheticQueueBook(PROXY_2);
    SyntheticQueueBookRouted btc;
    address lp = makeAddr("lp");
    address ana = makeAddr("ana");

    function setUp() public {
        vm.createSelectFork("rise_testnet", FORK_BLOCK);
    }

    function _btcParams() internal pure returns (SyntheticQueueBookCore.Params memory) {
        return SyntheticQueueBookCore.Params({
            maxLongOI: 0.05e18,
            maxShortOI: 0.05e18,
            maxLeverage: 10,
            maintenanceBps: 500,
            winFeeBps: 200,
            liquidationRewardBps: 50,
            // testnet's BTC book is about 2% wide, so the mid sits about 1% from mark and the bid about 2% under it
            maxMidMarkBps: 150,
            marketSlippageBps: 300,
            poolCoverBps: 1_000,
            opensPaused: false
        });
    }

    function _upgradeAndDeployBtc() internal {
        SyntheticQueueBook impl = new SyntheticQueueBook(PERPS_MANAGER, COLLATERAL_MANAGER, ORACLE, USDC, ETH, ROUTER);
        SyntheticQueueBookRouted btcImpl =
            new SyntheticQueueBookRouted(PERPS_MANAGER, COLLATERAL_MANAGER, ORACLE, USDC, BTC, PROXY_2);
        vm.startPrank(DEPLOYER);
        IProxyAdminQ(PROXY_ADMIN).upgrade(PROXY_2, address(impl));
        btc = SyntheticQueueBookRouted(
            address(
                new TransparentUpgradeableProxy(
                    address(btcImpl),
                    PROXY_ADMIN,
                    abi.encodeCall(SyntheticQueueBookCore.initialize, (DEPLOYER, _btcParams()))
                )
            )
        );
        eth.setChildBook(address(btc), true);
        btc.setRestingTtl(2);
        vm.stopPrank();
    }

    function _fund(address who, uint256 amount) internal {
        deal(USDC, who, amount);
        vm.prank(who);
        IERC20(USDC).approve(address(btc), type(uint256).max);
    }

    function test_upgrade_keepsTheEthBookExactlyAsItWas() public {
        (uint256 shares, uint256 collateral, int256 net, uint256 longOI, uint256 shortOI) = eth.totals();
        int256 pool = eth.poolValue();
        SyntheticQueueBookCore.Params memory p = eth.params();
        uint256 margin = eth.positionOf(DEPLOYER).collateral;
        uint16 ttl = eth.restingTtlUnits();
        assertGt(shares, 0);
        assertEq(ttl, 2, "expiry was on before the upgrade");

        _upgradeAndDeployBtc();

        (uint256 shares2, uint256 collateral2, int256 net2, uint256 longOI2, uint256 shortOI2) = eth.totals();
        assertEq(shares2, shares);
        assertEq(collateral2, collateral);
        assertEq(net2, net);
        assertEq(longOI2, longOI);
        assertEq(shortOI2, shortOI);
        assertEq(eth.poolValue(), pool, "pool value unchanged");
        assertEq(eth.params().maxLeverage, p.maxLeverage);
        assertEq(eth.params().winFeeBps, p.winFeeBps);
        assertEq(eth.positionOf(DEPLOYER).collateral, margin);
        assertEq(eth.restingTtlUnits(), ttl);
        assertEq(eth.owner(), DEPLOYER);
        assertEq(eth.router(), ROUTER);
        assertTrue(eth.isChildBook(address(btc)));

        // the ETH book still trades on its own role, exactly as before
        vm.prank(DEPLOYER);
        eth.open(true, 0.1e18);
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH, PROXY_2), 1);
        assertGt(eth.restingExpiresAt(), block.timestamp);
        vm.prank(DEPLOYER);
        eth.cancelQueued();
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(ETH, PROXY_2), 0);
    }

    function test_btcBook_hasItsOwnPool_andTradesThroughTheRouter_withNoRoleOfItsOwn() public {
        _upgradeAndDeployBtc();
        (bool btcHasRole,) = IAccessManagerQ(ACCESS_MANAGER).hasRole(14, address(btc));
        assertFalse(btcHasRole, "the BTC book holds no RISEx role");
        int256 ethPool = eth.poolValue();

        // a lender funds the BTC pool only
        _fund(lp, 500e6);
        vm.prank(lp);
        btc.addLiquidity(500e6);
        assertEq(btc.poolValue(), 500e18);
        assertEq(eth.poolValue(), ethPool, "the ETH pool is a separate account and did not move");
        assertEq(btc.sharesOf(lp), 500e18);
        assertEq(eth.sharesOf(lp), 0);

        // a trader goes long 0.002 BTC: no shorts wait, so the book rests a buy at the mid, placed by the router
        _fund(ana, 50e6);
        vm.startPrank(ana);
        btc.depositMargin(50e6);
        btc.open(true, 0.002e18);
        vm.stopPrank();
        (int8 side, uint256 waiting,, uint256 price) = btc.queueView();
        assertEq(side, 1);
        assertEq(waiting, 0.002e18);
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(BTC, address(btc)), 1, "the order is the BTC book's");
        assertEq(IPerpsManager(PERPS_MANAGER).getTotalOpenOrders(BTC, PROXY_2), 0, "not the router's");
        assertEq(btc.restingExpiresAt(), (block.timestamp / 300 + 2) * 300, "with an expiry, through the router");

        // the venue sells into it; the fill is the BTC book's position and settles at the resting price
        VenueActorBtc venue = new VenueActorBtc();
        _grantRoleOnFork(address(venue));
        deal(USDC, address(venue), 100_000e6);
        venue.deposit(100_000e6);
        venue.place(false, 0.002e18 / BTC_STEP, price / BTC_TICK, false);
        assertEq(btc.venueSize(), 0.002e18);
        assertEq(eth.venueSize(), 0, "the router's own RISEx account holds nothing of it");
        btc.tendOrder();
        assertEq(btc.positionOf(ana).size, 0.002e18);
        assertEq(btc.positionOf(ana).entryPrice, price);

        // she closes at market, again through the router; the BTC pool pays nothing for it
        int256 btcPool = btc.poolValue();
        vm.prank(ana);
        btc.closeAtMarket(0.002e18, 0);
        assertEq(btc.positionOf(ana).size, 0);
        assertEq(btc.venueSize(), 0);
        assertGe(btc.poolValue(), btcPool - 0.01e18);
        assertEq(eth.poolValue(), ethPool, "the ETH pool never moved");

        // and the lender leaves with the BTC pool
        uint256 lpShares = btc.sharesOf(lp);
        vm.prank(lp);
        uint256 out = btc.removeLiquidity(lpShares);
        assertApproxEqAbs(out, 500e6, 1e6);
    }

    /// @dev The stand-in venue trader needs the order role to trade directly; the books under test get none here
    function _grantRoleOnFork(address account) internal {
        bytes32 rolesSlot = bytes32(uint256(0x40c6c8c28789853c7efd823ab20824bbd71718a8a5915e855f6f288c9a26ad00) + 1);
        address admin = makeAddr("risexAdmin");
        vm.store(
            ACCESS_MANAGER,
            keccak256(abi.encode(admin, keccak256(abi.encode(uint64(0), rolesSlot)))),
            bytes32(uint256(1))
        );
        vm.prank(admin);
        (bool ok,) = ACCESS_MANAGER.call(
            abi.encodeWithSignature("grantRole(uint64,address,uint32)", uint64(14), account, uint32(0))
        );
        require(ok, "grant");
    }
}

/// @dev A plain RISEx account trading BTC, standing in for the rest of the venue
contract VenueActorBtc {
    address constant USDC = 0x8c49BaEeC2Ea2356598Ef33eA5dd52267643E677;
    address constant CM = 0x12a62F302E2083bB75D28a4087367580741ad000;
    address constant PERPS = 0x6B3cb699940a1A1814c71b8260a01eaC86f26572;

    function deposit(uint256 amount) external {
        IERC20(USDC).approve(CM, amount);
        (bool ok,) = CM.call(abi.encodeWithSignature("deposit(address,address,uint256)", address(this), USDC, amount));
        require(ok, "deposit");
    }

    function place(bool buy, uint256 steps, uint256 tick, bool rest) external {
        IPerpsManager(PERPS)
            .placeOrder(
                IPerpsManager.PlaceOrderParams({
                    marketId: 1,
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
