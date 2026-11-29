// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPerpsManager} from "../../src/core/interfaces/IPerpsManager.sol";
import {ICollateralManager} from "../../src/core/interfaces/ICollateralManager.sol";
import {IRISExOracle} from "../../src/core/interfaces/IRISExOracle.sol";

interface ITestnetAccessManager {
    function grantRole(uint64 roleId, address account, uint32 executionDelay) external;
    function hasRole(uint64 roleId, address account) external view returns (bool, uint32);
    function canCall(address caller, address target, bytes4 selector) external view returns (bool, uint32);
}

/// @notice RISE testnet (chain 11155931) fork setup for the synthetic book experiment
/// @dev Addresses from `/v1/system/config` on 11 Nov 2026. Override the pinned block with TESTNET_FORK_BLOCK=<n>.
contract TestnetSetup is Test {
    uint256 constant TESTNET_CHAIN_ID = 11_155_931;
    uint256 constant DEFAULT_TESTNET_FORK_BLOCK = 59_313_000;

    address constant ROUTER = 0x980b8621b8e03c3F396E1dc34C00B14D84f2a20F;
    address constant PERPS_MANAGER = 0x6B3cb699940a1A1814c71b8260a01eaC86f26572;
    address constant COLLATERAL_MANAGER = 0x12a62F302E2083bB75D28a4087367580741ad000;
    address constant ACCESS_MANAGER = 0x1C9909EF68aC870ddb788dcE6955C4AC77A77a4C;
    address constant RISEX_ORACLE = 0xb588f71d964a8cDBFA0B4c2A918ccb659a6EF2eA;
    address constant USDC = 0x8c49BaEeC2Ea2356598Ef33eA5dd52267643E677;

    address constant PROXY_2 = 0xb070893EC0a416AC72ddD77D226f9513B327B1f1;
    address constant PROXY_ADMIN = 0x515a3B0B71819F7FE72B7C0FeE9A6f789000708C;
    address constant DEPLOYER = 0x8E2f075B24Fd64f3E4d0ccab1ade2646AdA9ABAb;

    uint64 constant ORDER_ROLE = 14;
    uint16 constant ETH_MARKET = 2;

    /// @dev OZ AccessManagerUpgradeable ERC-7201 namespace; `_roles` is the second field. Checked against the
    ///      router's live role-14 membership slot on 11 Nov.
    bytes32 constant AM_STORAGE = 0x40c6c8c28789853c7efd823ab20824bbd71718a8a5915e855f6f288c9a26ad00;

    function _forkTestnet() internal {
        vm.createSelectFork("rise_testnet", vm.envOr("TESTNET_FORK_BLOCK", DEFAULT_TESTNET_FORK_BLOCK));
        assertEq(block.chainid, TESTNET_CHAIN_ID);
        vm.label(ROUTER, "Router");
        vm.label(PERPS_MANAGER, "PerpsManager");
        vm.label(COLLATERAL_MANAGER, "CollateralManager");
        vm.label(ACCESS_MANAGER, "AccessManager");
        vm.label(RISEX_ORACLE, "Oracle");
        vm.label(USDC, "USDC");
    }

    /// @notice Grants the order role the way RISE will: an AccessManager admin calls `grantRole(14, account, 0)`.
    /// @dev The testnet admin is not discoverable (logs are pruned), so the fork writes a role-0 membership for a
    ///      stand-in admin and pranks it. The grant itself runs through the real AccessManager code.
    function grantOrderRole(address account) internal {
        address admin = makeAddr("risexAdmin");
        bytes32 rolesSlot = bytes32(uint256(AM_STORAGE) + 1);
        bytes32 role0 = keccak256(abi.encode(uint64(0), rolesSlot));
        bytes32 member = keccak256(abi.encode(admin, role0));
        vm.store(ACCESS_MANAGER, member, bytes32(uint256(1))); // since = 1, delay = 0
        (bool isAdmin,) = ITestnetAccessManager(ACCESS_MANAGER).hasRole(0, admin);
        assertTrue(isAdmin, "stand-in admin");
        vm.prank(admin);
        ITestnetAccessManager(ACCESS_MANAGER).grantRole(ORDER_ROLE, account, 0);
        (bool has,) = ITestnetAccessManager(ACCESS_MANAGER).hasRole(ORDER_ROLE, account);
        assertTrue(has, "role 14");
    }

    function markPrice() internal view returns (uint256) {
        return IRISExOracle(RISEX_ORACLE).getPerpsMarkPrice(ETH_MARKET);
    }

    function indexPrice() internal view returns (uint256) {
        return IRISExOracle(RISEX_ORACLE).getPerpsIndexPrice(ETH_MARKET);
    }

    function ethConfig() internal view returns (IPerpsManager.PerpsMarketConfig memory) {
        return IPerpsManager(PERPS_MANAGER).getMarketConfig(ETH_MARKET);
    }

    function venueSize(address account) internal view returns (int128) {
        return IPerpsManager(PERPS_MANAGER).getPosition(ETH_MARKET, account).size;
    }

    /// @dev Pins RISEx's ETH index and mark on every read path the engine and the book use
    bytes4 constant FETCH_PERPS_MARK = 0xdcff12e1;
    bytes4 constant FETCH_PERPS_INDEX = 0xd26694b4;
    bytes4 constant FETCH_PERPS_PRICES = 0x79c57db9;
    bytes4 constant GET_PERPS_PRICES = 0x9d7e7007;

    function mockPrices(uint256 index, uint256 mark) internal {
        vm.mockCall(RISEX_ORACLE, abi.encodeCall(IRISExOracle.getPerpsMarkPrice, (ETH_MARKET)), abi.encode(mark));
        vm.mockCall(RISEX_ORACLE, abi.encodeCall(IRISExOracle.getMarkPrice, (ETH_MARKET)), abi.encode(mark));
        vm.mockCall(RISEX_ORACLE, abi.encodeWithSelector(FETCH_PERPS_MARK, ETH_MARKET), abi.encode(mark));
        vm.mockCall(RISEX_ORACLE, abi.encodeCall(IRISExOracle.getPerpsIndexPrice, (ETH_MARKET)), abi.encode(index));
        vm.mockCall(RISEX_ORACLE, abi.encodeCall(IRISExOracle.getIndexPrice, (ETH_MARKET)), abi.encode(index));
        vm.mockCall(RISEX_ORACLE, abi.encodeWithSelector(FETCH_PERPS_INDEX, ETH_MARKET), abi.encode(index));
        bytes memory all = abi.encode(index, mark, mark, mark);
        vm.mockCall(RISEX_ORACLE, abi.encodeWithSelector(FETCH_PERPS_PRICES, ETH_MARKET), all);
        vm.mockCall(RISEX_ORACLE, abi.encodeWithSelector(GET_PERPS_PRICES, ETH_MARKET), all);
    }

    function dealUsdc(address to, uint256 amount) internal {
        deal(USDC, to, amount);
        assertEq(IERC20(USDC).balanceOf(to), amount, "deal USDC");
    }
}
