#!/usr/bin/env python3
"""Check every relative link in the repository's Markdown files.

A link passes when its target file or folder exists and, for `file.md#anchor` links, when the target has a
heading with that GitHub-style anchor. External links (http, mailto) are not fetched. Run from anywhere:

    python3 scripts/check-links.py            # all tracked Markdown outside vendored code
    python3 scripts/check-links.py docs       # only files under docs/

Exits 1 and lists each broken link as path:line when any fail.
"""

import re
import subprocess
import sys
import unicodedata
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
SKIP = ("contracts/lib/", "contracts/external/", "node_modules/")
LINK = re.compile(r"!?\[(?:[^\]\[]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
REF = re.compile(r"^\s*\[[^\]]+\]:\s*(\S+)", re.M)
FENCE = re.compile(r"^(```|~~~)")


def tracked_markdown(prefixes):
    out = subprocess.run(["git", "ls-files", "*.md"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    files = [p for p in out.splitlines() if not p.startswith(SKIP)]
    if prefixes:
        files = [p for p in files if any(p.startswith(x.rstrip("/") + "/") or p == x for x in prefixes)]
    return files


def slug(heading):
    text = re.sub(r"<[^>]+>", "", heading)
    text = re.sub(r"[`*_~]|\[([^\]]*)\]\([^)]*\)", lambda m: m.group(1) or "", text)
    text = unicodedata.normalize("NFKD", text).lower().strip()
    text = re.sub(r"[^\w\- ]", "", text)
    return text.replace(" ", "-")


def anchors(path, cache={}):
    if path not in cache:
        seen, found, fenced = {}, set(), False
        for line in path.read_text(encoding="utf-8").splitlines():
            if FENCE.match(line.strip()):
                fenced = not fenced
            if fenced:
                continue
            m = re.match(r"^#{1,6}\s+(.*?)\s*#*\s*$", line)
            if m:
                base = slug(m.group(1))
                n = seen.get(base, 0)
                seen[base] = n + 1
                found.add(base if n == 0 else f"{base}-{n}")
            for a in re.findall(r"<a\s+(?:name|id)=\"([^\"]+)\"", line):
                found.add(a)
        cache[path] = found
    return cache[path]


def links(text):
    fenced = False
    for number, line in enumerate(text.splitlines(), 1):
        if FENCE.match(line.strip()):
            fenced = not fenced
            continue
        if fenced:
            continue
        line = re.sub(r"`[^`]*`", "", line)
        for target in LINK.findall(line):
            yield number, target
        for target in REF.findall(line):
            yield number, target


def check(rel):
    src = ROOT / rel
    broken = []
    for number, target in links(src.read_text(encoding="utf-8")):
        if re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I) or target.startswith("//"):
            continue
        path, _, anchor = target.partition("#")
        path = unquote(path)
        dest = src if not path else (ROOT / path.lstrip("/") if path.startswith("/") else src.parent / path)
        if not dest.exists():
            broken.append(f"{rel}:{number}: {target} (no such file)")
        elif anchor and dest.suffix == ".md" and dest.is_file() and unquote(anchor).lower() not in anchors(dest):
            broken.append(f"{rel}:{number}: {target} (no such heading)")
    return broken


def main():
    files = tracked_markdown(sys.argv[1:])
    broken = [b for f in files for b in check(f)]
    for b in broken:
        print(b)
    print(f"{len(files)} files checked, {len(broken)} broken links")
    return 1 if broken else 0


if __name__ == "__main__":
    sys.exit(main())
