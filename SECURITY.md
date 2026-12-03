# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue or pull request:

- with GitHub's [private vulnerability reporting](https://github.com/ricsam/browser-mcp/security/advisories/new) for this repository, or
- by email to [security@browser-mcp.click](mailto:security@browser-mcp.click).

Describe the affected component (native CLI, server, dashboard, Helm chart or the hosted service at https://browser-mcp.click), the version, how to reproduce the problem and its impact. Do not send real tokens, passwords, capability URLs or private page captures; use synthetic data.

## Supported versions

Fixes go into the latest release of the CLI (`@ricsam/browser-mcp` on npm), the server images and the Helm chart, which share one version number. Update to the latest release before reporting a problem you found on an older one.

## Scope

[Security and trust limits](docs/security.mdx) describes what Browser MCP does and does not protect. For example, an MCP credential grants broad control of the paired browser by design; behaviour that the documentation describes as a limit is not a vulnerability by itself, but a way around a documented boundary is.
