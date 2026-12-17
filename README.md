# ![Mailu MCP](docs/mailu.svg)

[![CI](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ilyazheprog/mailu-mcp?color=147b71)](https://github.com/ilyazheprog/mailu-mcp/releases/latest)
[![Coverage gate](https://img.shields.io/badge/coverage_gate-90%25-167469)](scripts/coverage.sh)
[![CodeQL](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/codeql.yml/badge.svg)](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/codeql.yml)
[![MIT](https://img.shields.io/badge/license-MIT-38567d)](LICENSE)

**[Install with an AI agent](docs/INSTALL-AI.md)** · [Live demo](https://ilyazheprog.com/en/cases/mailu-mcp#demo) · [30 tools](docs/TOOLS.md) · [Security](SECURITY.md) · [Русский](README.ru.md)

Find messages, reconstruct conversations and prepare replies in an existing Mailu mailbox over local stdio. **Sending requires a human signature by default. Deletion starts disabled.**

[Signing and permissions](docs/PERMISSIONS.md) · [Two mailboxes in mcp.json](examples/mcp.json)

## Choose a mode

| Task               | Command                             | Scope                                                    |
| ------------------ | ----------------------------------- | -------------------------------------------------------- |
| Check connectivity | `node dist/src/main.js doctor`      | Verify IMAP and SMTP login over TLS without sending mail |
| Review the inbox   | `node dist/src/main.js --read-only` | Six read tools for a configured mailbox                  |
| Draft a reply      | `node dist/src/main.js`             | Full tool set after profile setup                        |

**Try this in full mode**

> Find the last conversation with Example Studio. Summarize what we agreed on, list open questions and save a reply as a draft.

The server reads mail over IMAP, groups messages by their headers and saves the draft locally. It also tries to sync the draft to the mailbox. You can inspect the output in your client before deciding whether to send it.

[Try the interactive inbox](https://ilyazheprog.com/en/cases/mailu-mcp#demo) · [Download a release](https://github.com/ilyazheprog/mailu-mcp/releases/latest) · [Changelog](CHANGELOG.md)

[![Simulation of a meeting reply. An edit invalidates the first signature and blocks submission until a new review.](docs/approval.gif)](https://ilyazheprog.com/en/cases/mailu-mcp#demo)

## What happens when you send

1. Request a review. Check To, Cc, Bcc, body text, HTML, attachments and prior contact warnings.
2. On a separate account or device, a human signs the exact revision with Ed25519. Editing the draft invalidates the approval. The default lifetime is five minutes.
3. The server verifies the signature and consumes it once. If the SMTP connection drops before a definitive response, the draft stays locked. Use `reconcile_send` to look for evidence in Sent without submitting the message again.

In signed mode, Trash and permanent deletion require separate reviews. Operators can explicitly enable unsigned sending or deletion independently. Other tools can still change flags, move messages between ordinary folders or manage connection profiles. Restrict these operations in your client.

## Try it without credentials

Use Linux with Node.js 22.16+ or 24, Python 3.12+, npm and OpenSSL. The test suite uses synthetic messages and local TLS fixtures.

```bash
git clone https://github.com/ilyazheprog/mailu-mcp.git
cd mailu-mcp
npm ci --ignore-scripts
npm test
node dist/src/main.js mailbox list
```

A fresh checkout prints `[]`. To connect an existing test mailbox, run `node dist/src/main.js mailbox add work` in your own terminal. Enter passwords there and keep them out of chat. Configure the client with [the Codex example](examples/codex-config.toml), restart it and call `test_connection`. This checks IMAP and SMTP without sending a message.

**Before connecting real mail**, read the [security model](SECURITY.md). Tool results may reach your model provider. Keep the reviewer’s private key, installed code and operator secrets outside the AI client’s control.

## Under the hood

| Component                  | Responsibility                                                      |
| -------------------------- | ------------------------------------------------------------------- |
| TypeScript and the MCP SDK | Local stdio transport, input validation, drafts and approval checks |
| Python standard library    | IMAP over TLS, MIME parsing and Unicode folder names                |
| Nodemailer                 | SMTP submission and MIME generation                                 |
| AES-256-GCM vault          | Connection profiles and workflow state, with a separate key file    |

Downloaded attachments and review files live outside the encrypted vault. Protect those directories separately. A clean installation exposes six setup tools. Restart after adding a profile to access up to 30 tools depending on permissions.

This independent project is in early development. Review the [deployment checks and limitations](docs/VALIDATION.md) before relying on it. See the [operator guide](docs/SETUP.md) for Docker, key setup, recovery and attachment handling.

## Tests and coverage

CI enforces 90% line coverage separately for compiled TypeScript and the Python IMAP worker. Open a [CI run](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/ci.yml) for per-file results on Node 22 and 24.

[Verify build provenance](docs/SETUP.md#verify-build-provenance) · [OpenSSF Scorecard](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/scorecard.yml)

```bash
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install coverage==7.10.7
npm run coverage
```

[MIT license](LICENSE) · [Ilya Zhenetskij](https://ilyazheprog.com/en)
