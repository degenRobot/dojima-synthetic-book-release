// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {ProxyAdmin} from "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {SyntheticQueueBook} from "../../src/synthetic-book/SyntheticQueueBook.sol";
import {SyntheticQueueBookCore} from "../../src/synthetic-book/SyntheticQueueBookCore.sol";
import {SyntheticQueueBookRouted} from "../../src/synthetic-book/SyntheticQueueBookRouted.sol";

/// @notice Deploys a fresh ETH router and routed BTC book on RISE testnet. Both start paused.
/// @dev RISEx must grant role 14 to the ETH proxy before either book can place venue orders.
contract DeployBook is Script {
    address constant PERPS = 0x6B3cb699940a1A1814c71b8260a01eaC86f26572;
    address constant COLLATERAL = 0x12a62F302E2083bB75D28a4087367580741ad000;
    address constant ORACLE = 0xb588f71d964a8cDBFA0B4c2A918ccb659a6EF2eA;
    address constant ROUTER = 0x980b8621b8e03c3F396E1dc34C00B14D84f2a20F;
    address constant USDC = 0x8c49BaEeC2Ea2356598Ef33eA5dd52267643E677;

    function run() external returns (address eth, address btc, address admin) {
        require(block.chainid == 11_155_931, "RISE testnet only");
        (, address deployer,) = vm.readCallers();
        vm.startBroadcast(deployer);
        admin = address(new ProxyAdmin());
        SyntheticQueueBook ethImpl = new SyntheticQueueBook(PERPS, COLLATERAL, ORACLE, USDC, 2, ROUTER);
        eth = _proxy(address(ethImpl), admin, deployer);
        SyntheticQueueBookRouted btcImpl = new SyntheticQueueBookRouted(PERPS, COLLATERAL, ORACLE, USDC, 1, eth);
        btc = _proxy(address(btcImpl), admin, deployer);
        SyntheticQueueBook(eth).setChildBook(btc, true);
        SyntheticQueueBook(eth).setRestingTtl(2);
        SyntheticQueueBookRouted(btc).setRestingTtl(2);
        vm.stopBroadcast();

        require(ProxyAdmin(admin).owner() == deployer, "proxy admin owner");
        require(SyntheticQueueBook(eth).owner() == deployer && SyntheticQueueBookRouted(btc).owner() == deployer, "book owner");
        require(SyntheticQueueBook(eth).isChildBook(btc) && address(SyntheticQueueBookRouted(btc).orderRouter()) == eth, "routing");
        console2.log("ETH book and order router", eth);
        console2.log("BTC routed book", btc);
        console2.log("ProxyAdmin", admin);
    }

    function _proxy(address implementation, address admin, address owner) private returns (address) {
        SyntheticQueueBookCore.Params memory params = SyntheticQueueBookCore.Params({
            maxLongOI: 0,
            maxShortOI: 0,
            maxLeverage: 20,
            maintenanceBps: 100,
            winFeeBps: 0,
            liquidationRewardBps: 10,
            maxMidMarkBps: 25,
            marketSlippageBps: 100,
            poolCoverBps: 100,
            opensPaused: true
        });
        return address(new TransparentUpgradeableProxy(
            implementation, admin, abi.encodeCall(SyntheticQueueBookCore.initialize, (owner, params))
        ));
    }
}
