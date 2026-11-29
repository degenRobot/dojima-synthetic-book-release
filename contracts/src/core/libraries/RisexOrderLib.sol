// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title RisexOrderLib
/// @notice Builds RISExUniversalRouter V1 payloads on chain and decodes the 88-bit order word
/// @dev Router V1 layout (RISEx source, Feb 2026, and checked on a fork of RISE testnet in Nov 2026):
///      place:  header(1) ‖ orderData(11) ‖ permit
///      cancel: header(1) ‖ marketId(2) ‖ restingOrderId(5) ‖ permit
///      header = version(3 bits, =1) ‖ flags(5 bits)
///      ERC-1271 permit (flag 0x09): account(20) ‖ signer(20) ‖ deadline(4) ‖ nonceAnchor(6) ‖ nonceBitmap(1) ‖ signature
///      orderData = marketId(16) ‖ sizeSteps(32) ‖ priceTicks(24) ‖ ttl-free flags(8) ‖ headerVersion and padding
library RisexOrderLib {
    uint8 internal constant FLAG_PERMIT_ERC1271 = 0x09;

    bytes32 internal constant PLACE_ACTION = keccak256("RISE_PERPS_PLACE_ORDER_V1");
    bytes32 internal constant CANCEL_ACTION = keccak256("RISE_PERPS_CANCEL_ORDER_V1");
    bytes32 internal constant LEVERAGE_ACTION = keccak256("RISE_PERPS_UPDATE_LEVERAGE_V1");

    bytes32 internal constant VERIFY_WITNESS_TYPEHASH = keccak256(
        "VerifyWitness(address account,address target,bytes32 hash,uint48 nonceAnchor,uint8 nonceBitmap,uint32 deadline)"
    );

    /// @dev Bits of the order flags byte
    uint8 internal constant SIDE_SELL = 0x01;
    uint8 internal constant POST_ONLY = 0x02;
    uint8 internal constant REDUCE_ONLY = 0x04;

    struct Order {
        uint16 marketId;
        uint32 sizeSteps;
        uint24 priceTicks;
        bool sell;
        bool reduceOnly;
        bool postOnly;
        uint8 orderType; // 0 market, 1 limit
        uint8 timeInForce; // 0 GTC, 1 GTT, 2 FOK, 3 IOC
    }

    function decode(uint88 data) internal pure returns (Order memory o) {
        uint256 d = data;
        o.marketId = uint16(d >> 70);
        o.sizeSteps = uint32(d >> 38);
        o.priceTicks = uint24(d >> 14);
        uint8 f = uint8(d >> 6);
        o.sell = f & SIDE_SELL != 0;
        o.postOnly = f & POST_ONLY != 0;
        o.reduceOnly = f & REDUCE_ONLY != 0;
        o.orderType = (f >> 5) & 0x01;
        o.timeInForce = f >> 6;
    }

    /// @notice Inverse of `decode`; STP mode is ExpireMaker (0)
    function encode(Order memory o) internal pure returns (uint88) {
        uint256 f = (o.sell ? SIDE_SELL : 0) | (o.postOnly ? POST_ONLY : 0) | (o.reduceOnly ? REDUCE_ONLY : 0)
            | (uint256(o.orderType) << 5) | (uint256(o.timeInForce) << 6);
        return uint88(
            (uint256(o.marketId) << 70) | (uint256(o.sizeSteps) << 38) | (uint256(o.priceTicks) << 14) | (f << 6)
                | (uint256(1) << 1)
        );
    }

    function header(uint8 flags) internal pure returns (uint8) {
        return uint8((1 << 5) | (flags & 0x1F));
    }

    function placeHash(uint88 data) internal pure returns (bytes32) {
        return keccak256(abi.encode(PLACE_ACTION, FLAG_PERMIT_ERC1271, data, uint16(0), uint64(0), uint16(0)));
    }

    /// @dev Router flag for a place payload that carries `ttlUnits` (good-till-time orders)
    uint8 internal constant FLAG_TTL = 0x10;

    /// @notice `placeHash` for an order with an expiry: the TTL flag is part of the signed flags
    function placeHashTtl(uint88 data, uint16 ttlUnits) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(PLACE_ACTION, FLAG_PERMIT_ERC1271 | FLAG_TTL, data, uint16(0), uint64(0), ttlUnits)
        );
    }

    /// @notice place: header(1) ‖ orderData(11) ‖ ttlUnits(2) ‖ permit
    function placePayloadTtl(uint88 data, uint16 ttlUnits, bytes memory permit) internal pure returns (bytes memory) {
        return abi.encodePacked(header(FLAG_PERMIT_ERC1271 | FLAG_TTL), bytes11(data), ttlUnits, permit);
    }

    function cancelHash(uint16 marketId, uint40 orderId) internal pure returns (bytes32) {
        return keccak256(abi.encode(CANCEL_ACTION, marketId, orderId));
    }

    function leverageHash(uint16 marketId, uint8 leverage) internal pure returns (bytes32) {
        return keccak256(abi.encode(LEVERAGE_ACTION, marketId, leverage));
    }

    /// @notice EIP-712 digest RISExAuthorization asks the account to sign; `target` is the router
    function witnessDigest(
        bytes32 domainSeparator,
        address account,
        address target,
        bytes32 actionHash,
        uint48 anchor,
        uint8 bitmap,
        uint32 deadline
    ) internal pure returns (bytes32) {
        bytes32 structHash =
            keccak256(abi.encode(VERIFY_WITNESS_TYPEHASH, account, target, actionHash, anchor, bitmap, deadline));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    /// @dev Signer is the account itself, so RISEx asks the account's `isValidSignature`. The one-byte signature is a
    ///      placeholder: the account answers from the digest the gateway approved, not from these bytes.
    function permit1271(address account, uint32 deadline, uint48 anchor, uint8 bitmap)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(account, account, deadline, anchor, bitmap, bytes1(0x00));
    }

    function placePayload(uint88 data, bytes memory permit) internal pure returns (bytes memory) {
        return abi.encodePacked(header(FLAG_PERMIT_ERC1271), bytes11(data), permit);
    }

    function cancelPayload(uint16 marketId, uint40 orderId, bytes memory permit) internal pure returns (bytes memory) {
        return abi.encodePacked(header(FLAG_PERMIT_ERC1271), marketId, orderId, permit);
    }

    function leveragePayload(uint16 marketId, uint8 leverage, bytes memory permit)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(header(FLAG_PERMIT_ERC1271), marketId, leverage, permit);
    }
}
