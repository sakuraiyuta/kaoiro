---
title: Bundle the independently versioned web client
status: accepted
date: 2027-01-01
opened: 2027-01-01
supersedes: []
superseded_by: null
related_adrs: [7, 20, 66, 69]
---

# ADR-0096 — Bundle the independently versioned web client

## Context

The separate kaoiro-client.web uses the public protocol and can also run on
its own origin. Supplying it in the server image permits a browser-only start
while preserving the independently developed client and its own releases.

## Decision

The server image includes a fixed, checksum-pinned client release. The
installation selects the entry at `/` using `KAOIRO_DEFAULT_CLIENT`.
Production releases default to kaoiro-client.web. An installation can select
`dashboard` during the transition. Source development and tests default to the
dashboard. Both clients retain links to each
other, share the server's session, and use the public protocol. Device approval
remains available independently of the chosen entry. Before removing the
existing dashboard, its device approval source and dependencies must first be
extracted and verified without `dashboard/`.

The two bundled clients share an origin and trust boundary. Different paths and
content policies do not isolate browser storage or script authority. A
compromise of one can compromise the other. The separate-origin deployment has
its own boundary. See the [threat model](../architecture/security-threat-model.md).

The client release has its own version and source revision. The server and
other main-repository components retain their existing build identity and
[ADR-0069](0069-reduce-release-publication-and-native-state-protection.md)
release decisions. Neither identity proves protocol compatibility. Image CI
exercises the bundled client against the real server.

## Consequences

A working installation still includes a client without a separate deployment,
and continues to exercise the public protocol. Image builds depend on the
pinned client release and carry its notices. Client updates and the default
selection remain separate decisions.
