// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {RisexOrderLib} from "../core/libraries/RisexOrderLib.sol";
import {IPerpsManager} from "../core/interfaces/IPerpsManager.sol";
import {IRISExAuthorization} from "../core/interfaces/IRISExAuthorization.sol";

interface IRisexPerpsRouter {
    function placePerpsOrder(bytes calldata payload) external returns (uint56 orderId);
    function cancelPerpsOrder(bytes calldata payload) external;
}

interface IBookOrderRouter {
    function routePlace(uint88 data, uint16 ttlUnits) external returns (uint56 orderId);
    function routeCancel(uint16 marketId, uint40 orderId) external;
    function approvedDigest(address account) external view returns (bytes32);
}

/// @title BookRouterLib
/// @notice The order-building half of `BookOrderRouter`, in a linked library so the router contract stays under the
///         code-size limit. Runs by delegatecall: the transient approval it writes is the router's own.
library BookRouterLib {
    uint256 internal constant NONCE_SLOTS = 208;
    bytes32 internal constant APPROVED_SLOT = keccak256("dojima.book.router.approved");

    function place(address router, address authorization, bytes32 domain, address book, uint88 data, uint16 ttlUnits)
        external
        returns (uint56 orderId)
    {
        (uint48 anchor, uint8 bitmap) = _freeNonce(authorization, book);
        uint32 deadline = uint32(block.timestamp);
        bytes32 action = ttlUnits == 0 ? RisexOrderLib.placeHash(data) : RisexOrderLib.placeHashTtl(data, ttlUnits);
        _approve(book, RisexOrderLib.witnessDigest(domain, book, router, action, anchor, bitmap, deadline));
        bytes memory permit = RisexOrderLib.permit1271(book, deadline, anchor, bitmap);
        orderId = IRisexPerpsRouter(router)
            .placePerpsOrder(
                ttlUnits == 0
                    ? RisexOrderLib.placePayload(data, permit)
                    : RisexOrderLib.placePayloadTtl(data, ttlUnits, permit)
            );
        _approve(book, 0);
    }

    function cancel(
        address router,
        address authorization,
        bytes32 domain,
        address book,
        uint16 marketId,
        uint40 orderId
    ) external {
        (uint48 anchor, uint8 bitmap) = _freeNonce(authorization, book);
        uint32 deadline = uint32(block.timestamp);
        _approve(
            book,
            RisexOrderLib.witnessDigest(
                domain, book, router, RisexOrderLib.cancelHash(marketId, orderId), anchor, bitmap, deadline
            )
        );
        IRisexPerpsRouter(router)
            .cancelPerpsOrder(
                RisexOrderLib.cancelPayload(marketId, orderId, RisexOrderLib.permit1271(book, deadline, anchor, bitmap))
            );
        _approve(book, 0);
    }

    function _approve(address account, bytes32 digest) private {
        bytes32 slot = keccak256(abi.encode(APPROVED_SLOT, account));
        assembly {
            tstore(slot, digest)
        }
    }

    function _freeNonce(address authorization, address account) private view returns (uint48 anchor, uint8 bitmap) {
        uint256 used;
        (anchor, used) = IRISExAuthorization(authorization).getNonceState(account);
        for (uint256 i; i < NONCE_SLOTS; ++i) {
            if ((used >> i) & 1 == 0) return (anchor, uint8(i));
        }
        return (anchor + 1, 0);
    }
}

/// @title BookOrderRouter
/// @notice Lets a contract that holds RISEx's order role place and cancel orders for other books. RISEx grants the
///         role per address, so one address holds it and each further market's book, a separate contract with
///         its own pool and its own RISEx account, sends its orders through here.
/// @dev    A book can only ever act for itself: the account in every routed order is `msg.sender`, and only books
///         the owner has registered may call. RISEx authenticates the order with an ERC-1271 permit signed by the
///         book; this contract approves that one digest in transient storage for the length of the router call,
///         and the book's `isValidSignature` answers from it.
abstract contract BookOrderRouter is IBookOrderRouter {
    /// @notice RISEx's universal router
    address public immutable router;
    address public immutable authorization;
    bytes32 public immutable authDomainSeparator;

    /// @custom:storage-location erc7201:dojima.storage.BookOrderRouter
    struct RouterStorage {
        mapping(address => bool) books;
    }

    // keccak256(abi.encode(uint256(keccak256("dojima.storage.BookOrderRouter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ROUTER_STORAGE_LOCATION =
        0xe5d3bda446708fb20960e89b7937f7d930cedb4659f048b414f6658d7593be00;

    event ChildBookSet(address indexed book, bool allowed);

    error NotChildBook(address caller);

    constructor(address router_, address perps_) {
        router = router_;
        authorization = IPerpsManager(perps_).getRisexAuthorization();
        (, string memory name, string memory version, uint256 chainId, address verifyingContract,,) =
            IRISExAuthorization(authorization).eip712Domain();
        authDomainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifyingContract
            )
        );
    }

    /// @notice Registers or removes a book that may route its own orders through this contract
    /// @dev Operating rule, not enforced here (the host contract is at its size limit): pause a book's opens and
    ///      let its queue empty before removing it. A removed book cannot cancel an order it has resting; its
    ///      traders can still leave, and with an expiry set the order lapses on RISEx by itself.
    function setChildBook(address book, bool allowed) external {
        _checkRouterAdmin();
        _r().books[book] = allowed;
        emit ChildBookSet(book, allowed);
    }

    function isChildBook(address book) external view returns (bool) {
        return _r().books[book];
    }

    /// @notice The digest `account` should accept right now; zero outside a router call made for it
    function approvedDigest(address account) external view returns (bytes32 digest) {
        bytes32 slot = keccak256(abi.encode(BookRouterLib.APPROVED_SLOT, account));
        assembly {
            digest := tload(slot)
        }
    }

    /// @notice Places the calling book's order `data` on RISEx; `ttlUnits` is nonzero for a good-till-time order
    function routePlace(uint88 data, uint16 ttlUnits) external returns (uint56 orderId) {
        return BookRouterLib.place(router, authorization, authDomainSeparator, _onlyChildBook(), data, ttlUnits);
    }

    /// @notice Cancels the calling book's resting order
    function routeCancel(uint16 marketId, uint40 orderId) external {
        BookRouterLib.cancel(router, authorization, authDomainSeparator, _onlyChildBook(), marketId, orderId);
    }

    /// @dev Who may register books
    function _checkRouterAdmin() internal view virtual;

    function _onlyChildBook() private view returns (address book) {
        book = msg.sender;
        if (!_r().books[book]) revert NotChildBook(book);
    }

    function _r() private pure returns (RouterStorage storage $) {
        assembly {
            $.slot := ROUTER_STORAGE_LOCATION
        }
    }
}
