#!/usr/bin/env python3
"""Static checks of the publication workflows (issue #1826): the trial's two
release assets keep fixed names, only the job decide-latest of
publish-trial.yml makes a release the latest one, and that job runs one at a
time. The YAML is read as text."""
from pathlib import Path
import re
import unittest

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github/workflows"
TRIAL = (WORKFLOWS / "publish-trial.yml").read_text()
RUNNER = (WORKFLOWS / "publish-runner.yml").read_text()
FILES = ("kaoiro-trial", "compose.yaml", "kaoiro-trial-windows.cmd")
RENDER_NOTE = (
    '\n          mkdir -p "$out/assets"\n'
    '          node scripts/release-tag.mjs render-note '
    '"$GITHUB_REPOSITORY" \\\n'
    '            "$TAG" "$revision" > "$out/notes.md"\n'
)
CHECKOUT_TAG = 'git checkout --detach "$revision"'
NOTE_PROBLEM = "the build must render notes before checking out the tag"


def problems(trial, runner):
    found = []
    publish, _, decide = trial.partition("\n  decide-latest:\n")
    if ("\n  TRIAL_ARCHIVE: kaoiro-trial.tar.gz\n" not in trial or
            re.search(r"kaoiro-trial-\S*\.tar\.gz", trial)):
        found.append("the archive name is not the fixed one")
    if f"            {' '.join(FILES)}\n" not in publish or not all(
            f'tar -xOzf "candidate/assets/$name" {name} |\n'
            f"            cmp - candidate/{name}\n" in publish
            for name in FILES):
        found.append("the archive does not hold and compare the three files")
    if "-f make_latest=false" not in publish or "make_latest=true" in publish:
        found.append("the publish job does not keep make_latest=false")
    if "      group: trial-latest\n      cancel-in-progress: false\n" \
            not in decide:
        found.append("decide-latest has no fixed concurrency group")
    if "--latest=false" not in runner or "-f make_latest=false" not in runner:
        found.append("publish-runner.yml does not keep both false flags")
    build, _, _ = runner.partition("\n  publish:\n")
    before_checkout, checkout, _ = build.partition(CHECKOUT_TAG)
    if (not checkout or RENDER_NOTE not in before_checkout or
            build.count("notes.md") != 1):
        found.append(NOTE_PROBLEM)
    return found


class PublishTrialWorkflowTests(unittest.TestCase):
    def test_the_workflows_keep_the_rules(self):
        self.assertEqual(problems(TRIAL, RUNNER), [])

    def test_each_rule_fails_when_broken(self):
        for old, new in (
            ("name=$TRIAL_ARCHIVE", 'name="kaoiro-trial-${TAG#v}.tar.gz"'),
            ("compose.yaml kaoiro-trial-windows.cmd\n", "compose.yaml\n"),
            ("cmp - candidate/kaoiro-trial-windows.cmd", "cat"),
            ("-f make_latest=false", "-f make_latest=true"),
            ("group: trial-latest", "group: trial-latest-${{ inputs.tag }}"),
            ("cancel-in-progress: false\n    steps:\n      - uses",
             "cancel-in-progress: true\n    steps:\n      - uses"),
        ):
            with self.subTest(old=old):
                self.assertIn(old, TRIAL)
                self.assertTrue(problems(TRIAL.replace(old, new, 1), RUNNER))
        self.assertTrue(problems(TRIAL, RUNNER.replace("--latest=false", "")))
        for modified in (
            RUNNER.replace(RENDER_NOTE, "\n").replace(
                CHECKOUT_TAG, CHECKOUT_TAG + RENDER_NOTE.rstrip("\n")),
            RUNNER.replace('> "$out/notes.md"\n',
                           '> "$out/notes.md" || true\n'),
            RUNNER.replace('          pnpm install --frozen-lockfile\n',
                           '          cat "$note" > "$out/notes.md"\n'
                           '          pnpm install --frozen-lockfile\n'),
        ):
            self.assertIn(NOTE_PROBLEM, problems(TRIAL, modified))


if __name__ == "__main__":
    unittest.main()
