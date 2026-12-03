# Documentation scope

This repository is public. Write user-facing documentation for people installing, using, or operating their own Browser MCP instance, and contributor documentation for people building and testing it.

- Include commands, required URLs, configuration, product behavior, supported platforms, security boundaries, and actionable limitations.
- Do not include our hosting provider, bucket names, infrastructure topology, cluster, node or namespace names, internal credentials/workflow setup, release coordination, production promotion or backup records, reset authorizations, links to private trackers or repositories, or verification records. Maintainers keep the hosted service's deployment, its release records and verification evidence in a private repository outside this one; never add them here, not even under an internal-looking directory.
- This is a greenfield product with no existing Helm users. Do not invent migration or backward-compatibility instructions for retired development URLs.
- Document the actual published version and supported behavior; verify facts rather than adding stale pending-release disclaimers or internal planning notes.
- Do not hide a real installation constraint merely because it reflects an implementation choice. Explain what the user must configure or do instead.

Apply this to the public docs site, root/package/chart READMEs, contributor documents, code comments and user-facing configuration comments. Every Markdown file under `docs/` is served by the docs site, including pages that are not in its navigation. Do not republish immutable artifacts just to change bundled documentation.
