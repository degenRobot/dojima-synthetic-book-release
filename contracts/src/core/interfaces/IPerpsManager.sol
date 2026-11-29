// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IPerpsManager
/// @notice Interface for the RISEx PerpsManager contract (RISE mainnet, chain 4153)
/// @dev Subset of functions needed for SubAccount integration.
///      RISEx uses user-defined value types that are ABI-encoded as plain integers:
///      `WideOrderId` = uint56, `RestingOrderId` = uint40.
interface IPerpsManager {
    // ============ Enums ============

    enum OrderSide {
        Buy,
        Sell
    }

    enum STPMode {
        ExpireMaker,
        ExpireTaker,
        ExpireBoth
    }

    enum OrderType {
        Market,
        Limit
    }

    enum TimeInForce {
        GoodTillCancelled,
        GoodTillTime,
        FillOrKill,
        ImmediateOrCancel
    }

    enum MarginMode {
        Cross,
        Isolated
    }

    // ============ Structs ============

    /// @notice Order placement parameters (IOrdersManager.PlaceOrderParams)
    struct PlaceOrderParams {
        uint16 marketId;
        uint32 sizeSteps; // size = sizeSteps * market.stepSize
        uint24 priceTicks; // price = priceTicks * market.stepPrice
        uint16 ttlUnits; // 5-minute units, GoodTillTime only
        OrderSide side;
        STPMode stpMode;
        OrderType orderType;
        bool postOnly;
        bool reduceOnly;
        TimeInForce timeInForce;
        uint8 headerVersion;
        uint16 builderId;
    }

    /// @notice Order cancellation parameters (IOrdersManager.CancelOrderParams)
    struct CancelOrderParams {
        uint16 marketId;
        uint40 orderId; // RestingOrderId
    }

    struct UpdateMarginModeParams {
        uint16 marketId;
        MarginMode marginMode;
    }

    struct UpdateLeverageParams {
        uint16 marketId;
        uint8 leverage;
    }

    struct UpdateIsolatedPositionMarginBalanceParams {
        uint16 marketId;
        int256 amount; // USDC, 18 decimals
    }

    struct Position {
        int128 size;
        int128 quoteAmount;
        int128 lastFundingPayment;
        uint8 leverage;
        MarginMode marginMode;
        uint112 isolatedUsdcBalance;
    }

    /// @dev Matches the live mainnet layout. The published ABI JSON omits `matchPriceBandBps`.
    struct PerpsMarketConfig {
        string name;
        address quote;
        bool unlocked;
        uint8 maxLeverage;
        uint80 maintenanceMarginFactor;
        uint32 minOrderStep;
        uint32 maxOrderStep;
        uint32 oiLimitSteps;
        uint64 stepSize;
        uint64 stepPrice;
        uint24 matchPriceBandBps;
    }

    // ============ Trading ============

    /// @notice Places an order for msg.sender
    /// @return orderId WideOrderId (uint56): rest/ephemeral flag, side, userId and slot/nonce
    function placeOrder(PlaceOrderParams calldata params) external returns (uint56 orderId);

    /// @notice Cancels a resting order for msg.sender
    function cancelOrder(CancelOrderParams calldata params) external;

    /// @notice Cancels several resting orders in one market for msg.sender
    function cancelOrders(uint16 marketId, uint40[] calldata orderIds) external;

    function updateMarginMode(UpdateMarginModeParams calldata params) external;

    function updateLeverage(UpdateLeverageParams calldata params) external;

    function updateIsolatedPositionMarginBalance(
        UpdateIsolatedPositionMarginBalanceParams calldata params
    ) external;

    // ============ Views ============

    function getAccountRegistry() external view returns (address);

    function getFeeManager() external view returns (address);

    function getCollateralManager() external view returns (address);

    function getRisexAuthorization() external view returns (address);

    function getTotalMarkets() external view returns (uint256);

    function getMarketConfig(uint16 marketId) external view returns (PerpsMarketConfig memory);

    function getPosition(uint16 marketId, address account) external view returns (Position memory);

    function getLeverage(uint16 marketId, address account) external view returns (uint128);

    function getOpenOrders(
        uint16 marketId,
        address account,
        uint256 startIndex,
        uint256 limit
    ) external view returns (uint40[] memory);

    function getTotalOpenOrders(uint16 marketId, address account) external view returns (uint256);

    function getCrossMarginBalance(int256 totalTokenBalanceInUSDC, address account) external view returns (int256);

    function getTotalCrossMaintenanceMargin(address account) external view returns (uint256);

    function getTotalCrossInitialMargin(address account) external view returns (uint256);
}
