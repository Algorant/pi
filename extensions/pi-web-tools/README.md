# pi-web-tools

## Purpose

Registers the codemode-only `x_bookmarks` tool for syncing, curating, and
reading saved X bookmarks. The [xurl skill](../../skills/xurl/SKILL.md) covers
that workflow. It requires xurl and the Obsidian CLI; syncing also requires
the configured X credentials and the local fnox/Node runner.

Web research and interactive browsing are separate Pi MCP integrations, not this extension.

## Dependencies

- xurl
- obsidian
- fnox
- node

## Per-machine prerequisites

Set up xurl with the operator’s own X app and user login. Sync expects the operator’s fnox manifest at `~/.config/fnox/manifests/xurl.toml` and the sibling Node runner. Neither the manifest nor any credential is part of this source. Configure the local vault through the companion pi-memory settings and use the Obsidian CLI; bookmark tools do not use pi-memory's disk backend. Sync’s existing-Base comparison uses `Bun.YAML`, so reproducing it needs a Pi runtime with that API. X reads can incur charges; sync and curate write to the configured vault.
