# Changelog

## [0.3.0](https://github.com/ilyazheprog/mailu-mcp/compare/v0.2.0...v0.3.0) (2026-12-17)


### Features

* configure mailbox deletion, optional unsigned actions and per-connection limits ([#18](https://github.com/ilyazheprog/mailu-mcp/issues/18)) ([98f4781](https://github.com/ilyazheprog/mailu-mcp/commit/98f47812a7e920e9a24d72728593ace354dc24ee))

## [0.2.0](https://github.com/ilyazheprog/mailu-mcp/compare/v0.1.3...v0.2.0) (2026-12-17)


### Features

* add read-only MCP, mailbox diagnostics and signed dependency inventory ([#15](https://github.com/ilyazheprog/mailu-mcp/issues/15)) ([3d72e7d](https://github.com/ilyazheprog/mailu-mcp/commit/3d72e7db4524a86d23c60e5c0fd769064ec953b9))

## [0.1.3](https://github.com/ilyazheprog/mailu-mcp/compare/v0.1.2...v0.1.3) (2026-12-17)


### Bug Fixes

* attest MCPB builds and verify provenance before registry publication ([#13](https://github.com/ilyazheprog/mailu-mcp/issues/13)) ([ac5248e](https://github.com/ilyazheprog/mailu-mcp/commit/ac5248e24402cb1426d7a8eeb47dad3186178bd3))

## [0.1.2](https://github.com/ilyazheprog/mailu-mcp/compare/v0.1.1...v0.1.2) (2026-12-17)


### Bug Fixes

* derive registry checksums from release bundles and automate releases ([#11](https://github.com/ilyazheprog/mailu-mcp/issues/11)) ([bac7ad6](https://github.com/ilyazheprog/mailu-mcp/commit/bac7ad6fc0619dd983fefde78b2982652df67b59))

## 0.1.1 — 2026-12-18

- Preserve HTTP and HTTPS links in outgoing HTML drafts and generated plain text. Incoming HTML still loses all attributes.
- Check authenticated IMAP capabilities when replacing drafts. On servers with UIDPLUS, retire only the previous draft UID after saving the replacement.
- Report pending cleanup separately if the replacement was appended but the old copy could not be retired. Avoid retrying the append.

## 0.1.0 — 2026-12-15

First public release for Linux. Requires Node.js 22.16+ and Python 3.12+.

- Search and read IMAP threads, prepare drafts, and handle registered attachments.
- Manage local profiles and save workflow state in an AES-256-GCM vault.
- Review an exact draft revision on an isolated device. Send and delete operations require separate single-use Ed25519 signatures.
- Check Sent by Message-ID after an uncertain SMTP response. The server blocks automatic resubmission.
- Test with synthetic messages and local TLS fixtures. Try the [interactive mailbox](https://ilyazheprog.com/en/cases/mailu-mcp#demo) without credentials.

Read the [security model](SECURITY.md) and [deployment checklist](docs/VALIDATION.md) before connecting a mailbox. The MCPB bundle includes the server and its runtime JavaScript dependencies. Install Node and Python separately.
