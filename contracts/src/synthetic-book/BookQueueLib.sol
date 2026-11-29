// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title BookQueueLib
/// @notice Queue bookkeeping of the synthetic queue book that does not need to sit in the book's own bytecode.
/// @dev A linked library: the book calls it by delegatecall, so it works on the book's storage. It exists to
///      keep `SyntheticQueueBook` under the contract size limit.
library BookQueueLib {
    struct Entry {
        address trader;
        uint256 size; // ETH still waiting; 0 once filled or cancelled
    }

    /// @notice Puts an order ahead of everything waiting and returns the new head of the queue.
    /// @dev Entries before `head` are spent, so the slot before it is free. When there is none (the queue has
    ///      never been consumed, or earlier calls used the free slots), every entry moves up one.
    /// @param empty Whether nothing is waiting
    function pushFront(
        Entry[] storage queue,
        mapping(address => uint256) storage pending,
        uint256 head,
        bool empty,
        address trader,
        uint256 size
    ) external returns (uint256) {
        if (empty) {
            head = queue.length;
            queue.push(Entry(trader, size));
        } else if (head != 0) {
            queue[--head] = Entry(trader, size);
        } else {
            uint256 n = queue.length;
            queue.push(queue[n - 1]);
            for (uint256 i = n; i != 0; --i) {
                Entry memory e = queue[i - 1];
                queue[i] = e;
                if (pending[e.trader] == i) pending[e.trader] = i + 1;
            }
            queue[0] = Entry(trader, size);
        }
        pending[trader] = head + 1;
        return head;
    }

    /// @notice Removes `trader`'s waiting order and returns its size, zero when they have none
    function drop(Entry[] storage queue, mapping(address => uint256) storage pending, address trader)
        external
        returns (uint256 size)
    {
        uint256 at = pending[trader];
        if (at == 0) return 0;
        Entry storage e = queue[at - 1];
        size = e.size;
        e.size = 0;
        pending[trader] = 0;
        // keep cancelled entries from piling up for later settlements to walk
        if (at == queue.length) queue.pop();
    }

    /// @notice The size of the entry at index `at - 1` and how much of it RISEx's `unsettled` fills cover,
    ///         given that fills go to the head of the queue first
    function shareOf(Entry[] storage queue, uint256 head, uint256 at, uint256 unsettled)
        external
        view
        returns (uint256 size, uint256 got)
    {
        uint256 ahead;
        for (uint256 i = head; i < at - 1; ++i) {
            ahead += queue[i].size;
        }
        size = queue[at - 1].size;
        got = unsettled <= ahead ? 0 : unsettled - ahead;
        if (got > size) got = size;
    }
}
