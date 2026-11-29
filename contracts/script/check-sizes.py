#!/usr/bin/env python3
"""Fail when a key contract's runtime headroom under EIP-170 (24,576 B) drops below its floor.

    forge build --sizes --json > sizes.json
    python3 script/check-sizes.py sizes.json

`floor` fails the check; `warn` only prints a GitHub warning. A contract missing from the build fails too, so a
rename cannot drop it from the gate silently. Raise a floor only on purpose and say why in the pull request.
"""

import json
import sys

# name: (floor, warn), in bytes of runtime margin
GATES = {
    # Testnet synthetic book: 144 B of headroom on 21 November 2026, so it gets its own lower floor and a warning.
    "SyntheticQueueBook": (100, 1000),
}


def main(path: str) -> int:
    with open(path) as f:
        sizes = json.load(f)
    failed = False
    for name, (floor, warn) in GATES.items():
        entry = sizes.get(name)
        if entry is None:
            print(f"::error::{name} is not in the build output; update contracts/script/check-sizes.py")
            failed = True
            continue
        margin = entry["runtime_margin"]
        line = f"{name}: runtime {entry['runtime_size']} B, margin {margin} B (floor {floor} B)"
        if margin < floor:
            print(f"::error::{line}")
            failed = True
        elif margin < warn:
            print(f"::warning::{line}")
        else:
            print(f"ok  {line}")
    return 1 if failed else 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))
