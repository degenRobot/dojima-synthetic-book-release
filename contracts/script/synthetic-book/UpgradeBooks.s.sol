// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {SyntheticQueueBook} from "../../src/synthetic-book/SyntheticQueueBook.sol";
import {SyntheticQueueBookCore} from "../../src/synthetic-book/SyntheticQueueBookCore.sol";
import {SyntheticQueueBookRouted} from "../../src/synthetic-book/SyntheticQueueBookRouted.sol";

interface IProxyAdminB {
    function upgrade(address proxy, address implementation) external;
    function getProxyImplementation(address proxy) external view returns (address);
    function owner() external view returns (address);
}

/// @notice Experiment 2: puts new implementations behind both testnet books. Proxy 2 is the ETH book and the order
///         router (it holds RISEx's order role); the BTC book is a routed book behind its own proxy. RISE testnet only.
/// @dev forge script script/synthetic-book/UpgradeBooks.s.sol --rpc-url rise_testnet --broadcast
///      Reads PRIVATE_KEY from the environment (the testnet deployer: ProxyAdmin owner and the books' owner).
///      `SyntheticQueueBook` links `BookRouterLib` and both books link `BookQueueLib`; forge deploys the libraries
///      first. No migration: storage is
///      unchanged. Afterwards it brings each book's RISEx position back to its traders' net, in case a fill
///      landed on an order nobody was waiting behind.
///      History: the BTC book and the router were first deployed on 14 November 2026 by `UpgradeToBookRouter`
///      (in git history; its record is under `broadcast/`).
contract UpgradeBooks is Script {
    uint256 constant TESTNET = 11_155_931;
    address constant PERPS_MANAGER = 0x6B3cb699940a1A1814c71b8260a01eaC86f26572;
    address constant COLLATERAL_MANAGER = 0x12a62F302E2083bB75D28a4087367580741ad000;
    address constant RISEX_ORACLE = 0xb588f71d964a8cDBFA0B4c2A918ccb659a6EF2eA;
    address constant ROUTER = 0x980b8621b8e03c3F396E1dc34C00B14D84f2a20F;
    address constant USDC = 0x8c49BaEeC2Ea2356598Ef33eA5dd52267643E677;
    address constant PROXY_ADMIN = 0x515a3B0B71819F7FE72B7C0FeE9A6f789000708C;
    address constant ETH_BOOK = 0xb070893EC0a416AC72ddD77D226f9513B327B1f1;
    address constant BTC_BOOK = 0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb;
    uint16 constant ETH_MARKET = 2;
    uint16 constant BTC_MARKET = 1;

    function run() external {
        require(block.chainid == TESTNET, "not RISE testnet");
        uint256 key = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(key);
        SyntheticQueueBook eth = SyntheticQueueBook(ETH_BOOK);
        SyntheticQueueBookRouted btc = SyntheticQueueBookRouted(BTC_BOOK);
        require(IProxyAdminB(PROXY_ADMIN).owner() == deployer, "deployer does not own ProxyAdmin");
        require(eth.owner() == deployer && btc.owner() == deployer, "deployer does not own the books");
        require(eth.isChildBook(BTC_BOOK), "BTC book is not registered");
        (uint256 ethShares, uint256 ethCollateral, int256 ethNet,,) = eth.totals();
        (uint256 btcShares, uint256 btcCollateral, int256 btcNet,,) = btc.totals();

        vm.startBroadcast(key);
        SyntheticQueueBook ethImpl =
            new SyntheticQueueBook(PERPS_MANAGER, COLLATERAL_MANAGER, RISEX_ORACLE, USDC, ETH_MARKET, ROUTER);
        IProxyAdminB(PROXY_ADMIN).upgrade(ETH_BOOK, address(ethImpl));
        SyntheticQueueBookRouted btcImpl =
            new SyntheticQueueBookRouted(PERPS_MANAGER, COLLATERAL_MANAGER, RISEX_ORACLE, USDC, BTC_MARKET, ETH_BOOK);
        IProxyAdminB(PROXY_ADMIN).upgrade(BTC_BOOK, address(btcImpl));
        eth.flattenToNet();
        btc.flattenToNet();
        vm.stopBroadcast();

        require(IProxyAdminB(PROXY_ADMIN).getProxyImplementation(ETH_BOOK) == address(ethImpl), "ETH upgrade");
        require(IProxyAdminB(PROXY_ADMIN).getProxyImplementation(BTC_BOOK) == address(btcImpl), "BTC upgrade");
        (uint256 s, uint256 c, int256 n,,) = eth.totals();
        require(s == ethShares && c == ethCollateral && n == ethNet, "ETH balances");
        (s, c, n,,) = btc.totals();
        require(s == btcShares && c == btcCollateral && n == btcNet, "BTC balances");
        // Flattening sells at market within the book's own price limit; on a thin testnet book it may fill nothing.
        // Then the stray position stays with the pool and `flattenToNet()` can be called again later.
        console2.log("ETH book: RISEx position minus traders' net", eth.venueSize() - ethNet);
        console2.log("BTC book: RISEx position minus traders' net", btc.venueSize() - btcNet);
        require(eth.isChildBook(BTC_BOOK) && address(btc.orderRouter()) == ETH_BOOK, "routing");
        console2.log("ETH book implementation", address(ethImpl));
        console2.log("BTC book implementation", address(btcImpl));
    }
}
