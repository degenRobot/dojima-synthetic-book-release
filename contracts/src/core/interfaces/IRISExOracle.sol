// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IRISExOracle
/// @notice RISEx price oracle (mainnet `0x8fC4…9503`, from `CollateralManager.getRisexOracle()`)
/// @dev Since block 26,068,740 the perps engine reads `getPerpsMarkPrice` for margin and equity, built from Stork
///      feeds. `getMarkPrice` and `getIndexPrice` remain as aliases. RISEx removed `getTokenPrice` and values USDC.e
///      collateral at its token amount. The implementation is unverified. Measured on forks at blocks 26,080,000 and
///      26,110,000: reads take Stork's latest value without Stork's one-hour check, use the oracle's own pushed fallback
///      price if that value is over 150 seconds old or not positive, and revert `InvalidPrice()` once neither is usable.
interface IRISExOracle {
    error InvalidPrice();

    /// @notice Mark price of `marketId`, the price RISEx margins positions at, 18 decimals
    function getPerpsMarkPrice(uint16 marketId) external view returns (uint256);

    /// @notice Index price of `marketId`, 18 decimals
    function getPerpsIndexPrice(uint16 marketId) external view returns (uint256);

    /// @notice Alias of `getPerpsIndexPrice`
    function getIndexPrice(uint16 marketId) external view returns (uint256);

    /// @notice Alias of `getPerpsMarkPrice`
    function getMarkPrice(uint16 marketId) external view returns (uint256);
}
