// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IRISExAuthorization
/// @notice Interface for the RISEx Authorization contract (RISE mainnet, chain 4153)
/// @dev Session keys, permissions and EIP-712 witness verification.
///      Nonces are bitmap-based: (`nonceAnchor`, `nonceBitmap`) where the bitmap is a bit index (RISEx accepts 0-207).
///      An anchor must be the account's current anchor or the next one.
interface IRISExAuthorization {
    enum Permission {
        None,
        All,
        Perps,
        Spot,
        MoveFund
    }

    enum SessionKeyStatus {
        None,
        Authorized,
        Expired,
        Revoked
    }

    /// @notice Registers `signer` for msg.sender with Permission.All. No signature needed.
    function registerSenderSigner(address signer, uint48 nonceAnchor, uint8 nonceBitmap, uint32 expiration) external;

    /// @notice Registers `signer` for `account` using an EIP-712 signature from the account
    function registerSigner(
        address account,
        address signer,
        string memory message,
        uint48 nonceAnchor,
        uint8 nonceBitmap,
        uint32 expiration,
        bytes memory accountSignature
    ) external;

    /// @notice Revokes `signer` for `account` using an EIP-712 signature from the account
    function revokeSigner(
        address account,
        address signer,
        uint48 nonceAnchor,
        uint8 nonceBitmap,
        bytes memory accountSignature
    ) external;

    function enablePermission(
        address account,
        address signer,
        uint48 nonceAnchor,
        uint8 nonceBitmap,
        Permission permission,
        bytes memory accountSignature
    ) external;

    function disablePermission(
        address account,
        address signer,
        uint48 nonceAnchor,
        uint8 nonceBitmap,
        Permission permission,
        bytes memory signerSignature
    ) external;

    /// @notice Verifies a witness signature for a contract account (EIP-1271/6492); consumes the nonce.
    ///         The signed VerifyWitness binds msg.sender as `target`.
    function verifyWitnessSignatureERC1271(
        address account,
        address signer,
        bytes32 hash,
        uint48 nonceAnchor,
        uint8 nonceBitmap,
        uint32 deadline,
        Permission permission,
        bytes memory signature
    ) external;

    /// @notice Grants `operator` a notional USD budget (18 decimals) to trade for `account` (PermitSingle).
    ///         Used for OperatorHub (API JWT flow, TP/SL). Can't overwrite an unexpired allowance.
    function approveSingle(
        address account,
        address operator,
        uint96 budget,
        uint32 allowanceExpiry,
        uint48 nonceAnchor,
        uint8 nonceBitmap,
        bytes memory signature
    ) external;

    /// @notice Zeroes msg.sender's allowance to `operator`
    function lockdownAllowance(address operator) external;

    function getAllowance(address account, address operator) external view returns (uint96 budget, uint32 expiry);

    function getSessionKeyStatus(address account, address signer) external view returns (SessionKeyStatus);

    function sessionKeys(
        address account,
        address signer
    ) external view returns (uint32 expiration, uint32 permissionBitmap, SessionKeyStatus status);

    function hasPermission(address account, address signer, Permission permission) external view returns (bool);

    function getNonceState(address account) external view returns (uint48 nonceAnchor, uint256 bitmap);

    function isNonceUsed(address account, uint48 nonceAnchor, uint8 nonceBitmap) external view returns (bool);

    function eip712Domain()
        external
        view
        returns (
            bytes1 fields,
            string memory name,
            string memory version,
            uint256 chainId,
            address verifyingContract,
            bytes32 salt,
            uint256[] memory extensions
        );

    function REGISTER_SIGNER_TYPEHASH() external pure returns (bytes32);

    function REVOKE_SIGNER_TYPEHASH() external pure returns (bytes32);

    function ENABLE_PERMISSION_TYPEHASH() external pure returns (bytes32);

    function DISABLE_PERMISSION_TYPEHASH() external pure returns (bytes32);

    function PERMIT_SINGLE_TYPEHASH() external pure returns (bytes32);
}
