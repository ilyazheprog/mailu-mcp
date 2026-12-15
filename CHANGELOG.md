# Changelog

## 0.1.0 — 2026-12-15

First public release for Linux. Requires Node.js 22.16+ and Python 3.12+.

- Search and read IMAP threads, prepare drafts, and handle registered attachments.
- Manage local profiles and save workflow state in an AES-256-GCM vault.
- Review an exact draft revision on an isolated device. Send and delete operations require separate single-use Ed25519 signatures.
- Check Sent by Message-ID after an uncertain SMTP response. The server blocks automatic resubmission.
- Test with synthetic messages and local TLS fixtures. Try the [interactive mailbox](https://ilyazheprog.com/en/cases/mailu-mcp#demo) without credentials.

Read the [security model](SECURITY.md) and [deployment checklist](docs/VALIDATION.md) before connecting a mailbox. The MCPB bundle includes the server and its runtime JavaScript dependencies. Install Node and Python separately.
