// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {SyntheticQueueBookCore} from "./SyntheticQueueBookCore.sol";
import {BookOrderRouter} from "./BookOrderRouter.sol";
import {IPerpsManager} from "../core/interfaces/IPerpsManager.sol";

/// @title SyntheticQueueBook
/// @notice A queue book that holds RISEx's order role (AccessManager role 14) and places its own orders on
///         `PerpsManager` directly. It is also the order router for further markets: each of those is a
///         `SyntheticQueueBookRouted` with its own pool and RISEx account, registered here by the owner.
///         On testnet this is the ETH book behind proxy 2, the address RISE granted the role to. That proxy was
///         migrated from the first design (`SyntheticBook`) on 13 November 2026; the one-off migration code was
///         removed afterwards and is in the git history (PR 53).
contract SyntheticQueueBook is SyntheticQueueBookCore, BookOrderRouter {
    constructor(
        address perps_,
        address collateralManager_,
        address oracle_,
        address usdc_,
        uint16 marketId_,
        address router_
    ) SyntheticQueueBookCore(perps_, collateralManager_, oracle_, usdc_, marketId_) BookOrderRouter(router_, perps_) {}

    function _checkRouterAdmin() internal view override {
        _checkOwner();
    }

    function _venuePlace(
        bool buy,
        uint32 steps,
        uint24 tick,
        bool postOnly,
        IPerpsManager.TimeInForce tif,
        uint16 ttlUnits
    ) internal override {
        perps.placeOrder(
            IPerpsManager.PlaceOrderParams({
                marketId: marketId,
                sizeSteps: steps,
                priceTicks: tick,
                ttlUnits: ttlUnits,
                side: buy ? IPerpsManager.OrderSide.Buy : IPerpsManager.OrderSide.Sell,
                stpMode: IPerpsManager.STPMode.ExpireMaker,
                orderType: IPerpsManager.OrderType.Limit,
                postOnly: postOnly,
                reduceOnly: false,
                timeInForce: tif,
                headerVersion: 0,
                builderId: 0
            })
        );
    }

    function _venueCancel(uint40[] memory ids) internal override {
        perps.cancelOrders(marketId, ids);
    }
}
