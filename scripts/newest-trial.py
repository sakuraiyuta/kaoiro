#!/usr/bin/env python3
"""Print the newest published trial release (issue #1826).

Reads the JSON list of releases from stdin and prints the published (neither
draft nor prerelease) trial-vYYYY.MM.DD.N release with the highest version
number. Versions compare as numbers: .10 is newer than .9.
"""
import json
import re
import sys

TAG = re.compile(r"^trial-v(\d{4})\.(\d{2})\.(\d{2})\.(\d+)$")

found = []
for release in json.load(sys.stdin):
    match = TAG.match(release["tag_name"])
    if match and not release["draft"] and not release["prerelease"]:
        found.append((tuple(map(int, match.groups())), release))
if not found:
    sys.exit("no published trial release")
print(json.dumps(max(found, key=lambda item: item[0])[1]))
