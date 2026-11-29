// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title ICollateralManager
/// @notice Interface for the RISEx CollateralManager contract (RISE mainnet, chain 4153)
/// @dev Holds collateral and handles deposits/withdrawals. RISEx's `Currency` type is ABI-encoded as `address`.
interface ICollateralManager {
    /// @notice Pulls `amount` of `token` from msg.sender and credits `account`
    function deposit(address account, address token, uint256 amount) external;

    /// @notice Withdraws `amount` of `token` from msg.sender's RISEx balance and sends it to `to`
    /// @dev May be rate-limited. RISEx removed its emergency withdrawal queue in block 26,068,740.
    function withdraw(address to, address token, uint256 amount) external;

    function getTokenBalance(address account, address token) external view returns (int256);

    function getAccountEquity(address account) external view returns (int256);

    function getWithdrawableUSDC(address account) external view returns (uint256);

    function getTotalTokenBalanceInUSDC(address account) external view returns (int256);

    function getSupportedCollateralTokens() external view returns (address[] memory);

    function getIsCollateralToken(address token) external view returns (bool);

    /// @notice The RISEx price oracle (see IRISExOracle)
    function getRisexOracle() external view returns (address);
}
