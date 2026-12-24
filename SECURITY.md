# Security Policy

## Status

kaoiro is a research prototype maintained by a single developer. There
is no security SLA: reports are read on a best-effort basis, and fixes
may take time or may not arrive. Deploy it with that in mind (see
"What an operator credential means" below).

## Trying kaoiro on your own machine

These notes apply whichever engine you use.

### What agents can do

- Read, change and delete files in the shared folder
- Read and change the sign-ins, keys and settings saved in the trial,
  including those of other engines
- Run commands
- Connect to the internet, to devices on the same network and to
  services on this computer

### What you should know first

- Agents may go ahead without asking you.
- They may send out information that they judge necessary for their
  work. kaoiro does not prompt them to do so.
- The answers of the AI can be wrong.
- Whether what you send is used to train AI depends on your contract and
  settings with each company.
- Your own contract and its prices apply to each engine (a service or
  tool of a company you use).

Use only accounts and information that you are willing to use here.
Details:
<https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/standalone-trial.md#risks>

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting ("Report a
vulnerability" under the repository's Security tab) rather than a
public issue, so that a fix can land before details become public.
A report with a reproduction path is far more likely to be addressed.
There is no guaranteed response time.

## What an operator credential means

Read this before deploying kaoiro anywhere.

The kaoiro client sends instructions and permission approvals to
connected agents. By design, **anyone holding an operator or admin token, or
an OAuth identity with the operator or admin role, can make agents read and
write files and run commands on the machines where those agents run** — the impact is
equivalent to remote command execution on those hosts.

Consequently:

- Treat an operator token like an SSH key to every agent host.
- Keep operator and viewer tokens separate; distribute operator
  credentials minimally.
- Terminate TLS in front of the server. Plain HTTP is supported only
  for VPN-internal deployments (see
  [the direct VPN deployment section of the network and login runbook](docs/operations/network-and-login.md#15-direct-vpn-deployment-no-nginx-plain-http-2026-07-26)).
- Token auth fails closed when `KAOIRO_CLIENT_TOKENS` is unset, and
  OAuth login rejects identities missing from the allow-list — keep
  that allow-list minimal, since it is what bounds who can hold the
  operator role.

## Known limitations

- No audit log of operator instructions yet.
- No masking of secrets that may appear in tool inputs shown to
  operators.
- Dependency updates happen on a best-effort basis.

The full threat model and the mitigations implemented today are
documented in
[security threat model](docs/architecture/security-threat-model.md).
