// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {SyntheticQueueBookCore} from "./SyntheticQueueBookCore.sol";
import {IBookOrderRouter} from "./BookOrderRouter.sol";
import {RisexOrderLib} from "../core/libraries/RisexOrderLib.sol";
import {IPerpsManager} from "../core/interfaces/IPerpsManager.sol";

/// @title SyntheticQueueBookRouted
/// @notice A queue book for one market that does not hold RISEx's order role. Its pool, its traders' margin and
///         its RISEx account are its own; only the act of placing and cancelling an order goes through
///         `orderRouter`, a `SyntheticQueueBook` that holds the role and has registered this book.
/// @dev    RISEx authenticates a routed order with an ERC-1271 permit signed by this contract. `isValidSignature`
///         accepts exactly the digest the router approved for this book during its own call, and nothing else.
contract SyntheticQueueBookRouted is SyntheticQueueBookCore {
    IBookOrderRouter public immutable orderRouter;

    constructor(
        address perps_,
        address collateralManager_,
        address oracle_,
        address usdc_,
        uint16 marketId_,
        address orderRouter_
    ) SyntheticQueueBookCore(perps_, collateralManager_, oracle_, usdc_, marketId_) {
        orderRouter = IBookOrderRouter(orderRouter_);
    }

    /// @notice ERC-1271: valid only for the digest the router is presenting for this book right now
    function isValidSignature(bytes32 hash, bytes calldata) external view returns (bytes4) {
        if (hash != bytes32(0) && orderRouter.approvedDigest(address(this)) == hash) return 0x1626ba7e;
        return 0xffffffff;
    }

    function _venuePlace(
        bool buy,
        uint32 steps,
        uint24 tick,
        bool postOnly,
        IPerpsManager.TimeInForce tif,
        uint16 ttlUnits
    ) internal override {
        orderRouter.routePlace(
            RisexOrderLib.encode(
                RisexOrderLib.Order({
                    marketId: marketId,
                    sizeSteps: steps,
                    priceTicks: tick,
                    sell: !buy,
                    reduceOnly: false,
                    postOnly: postOnly,
                    orderType: 1,
                    timeInForce: uint8(tif)
                })
            ),
            ttlUnits
        );
    }

    function _venueCancel(uint40[] memory ids) internal override {
        for (uint256 i; i < ids.length; ++i) {
            orderRouter.routeCancel(marketId, ids[i]);
        }
    }
}
