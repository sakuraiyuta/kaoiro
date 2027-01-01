# Contributing

- **Issues** are welcome for bug reports, questions, and improvement ideas.
- **Pull requests** are accepted at the maintainer's discretion. Small,
  focused fixes (typos, obvious bugs, broken links) are the most likely
  to be merged. Larger changes (new features, architectural changes)
  should start as an issue for discussion before any code is written,
  since this project's direction is still driven by ongoing research.
- Please keep the scope of a single PR narrow — it is easier to review
  and merge one small change than to reconcile a large one with an
  actively moving codebase.

See [README.md](README.md) for the project's architecture and design
documents under `docs/`.

Tests must not reach host services (the user service manager, `gh`,
`docker`) or the network; see
[docs/contributing/test-isolation.md](docs/contributing/test-isolation.md).

## Legacy dashboard compatibility

The legacy dashboard stays at `/index.html` until at least 2027-02-01 (JST).
It gets fixes for serious security problems only. During this period, server
changes must not break the legacy dashboard.

A serious security problem is one that makes unauthorized third-party
operations, disclosure of confidential information, or serious data
destruction realistically possible and cannot be prevented by a workaround
alone. Record the reason for an exception in the review. The dashboard is not
automatically removed when this period ends.
