#!/usr/bin/env python3
"""Tests of scripts/newest-trial.py (issue #1826)."""
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

SCRIPT = Path(os.environ.get(
    "NEWEST_TRIAL_SCRIPT",
    Path(__file__).resolve().parents[1] / "newest-trial.py"))


def release(version, draft=False, prerelease=False, prefix="trial-v2026.12."):
    return {"tag_name": prefix + version, "draft": draft,
            "prerelease": prerelease}


def newest(releases):
    done = subprocess.run([sys.executable, "-I", str(SCRIPT)],
                          input=json.dumps(releases), capture_output=True,
                          text=True, timeout=30)
    return done.returncode, done.stdout and json.loads(done.stdout)["tag_name"]


class NewestTrialTests(unittest.TestCase):
    def test_the_choice(self):
        for label, releases, want in (
            ("the highest version, whatever the order",
             [release("22.1"), release("23.1"), release("21.3")],
             "trial-v2026.12.23.1"),
            (".10 is newer than .9", [release("22.10"), release("22.9")],
             "trial-v2026.12.22.10"),
            ("drafts and prereleases are skipped",
             [release("24.1", draft=True), release("23.1", prerelease=True),
              release("22.1")], "trial-v2026.12.22.1"),
            ("other tags are skipped",
             [release("30.1", prefix="v2026.12."), release("23.1-rc"),
              release("22.1")], "trial-v2026.12.22.1"),
        ):
            with self.subTest(label):
                self.assertEqual(newest(releases), (0, want))

    def test_no_published_trial_is_an_error(self):
        self.assertEqual(newest([release("24.1", draft=True)])[0], 1)
        self.assertEqual(newest([])[0], 1)


if __name__ == "__main__":
    unittest.main()
