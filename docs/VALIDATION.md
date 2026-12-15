# Validation and remaining release checks

The implementation uses TypeScript on Node.js with a bundled Python standard-library IMAP/MIME helper. Python 3.12+ is a runtime dependency. No additional mail server or network service is deployed.

Use Python 3.12 and Ruff 0.17.7 for the Python checks. Run from the repository root.

```bash
npm ci --ignore-scripts
npm run check
npm run lint
ruff check python test
ruff format --check python test
npm test
npm run format:check
python3 -m py_compile python/imap_worker.py
# On a host with registry access:
npm audit --omit=dev
docker compose build
```

`npm test` uses Node's built-in runner in a single process, plus Python unittest. Tests use synthetic domains and local fixtures only. Loopback SMTP accepts only `test@example.test`; no automated test can send to an actual external SMTP account. Runtime configuration is not loaded by the fixture transport tests.

Covered checks include Russian/Unicode multipart MIME roundtrips through Nodemailer and the actual helper, Unicode attachment filenames, HTML stripping and plaintext fallback, malformed MIME/charsets, modified UTF-7 folders, empty folders, read-without-Seen flags, real imaplib authentication against an injected transcript, verified TLS context configuration, UIDVALIDITY, targeted MOVE fallback, thread reconstruction, recipient/header validation, opaque attachment IDs, symlinks, immutable hashes, prompt-injection-as-data, single-use/stale/expired/forged approvals, concurrent sends, duplicate prevention, blocklists/opt-outs, changing safety findings, rate limits, known SMTP rejection, uncertain SMTP, encrypted-vault restart recovery and tamper detection, confirmed acceptance with lost Sent APPEND, and reconciliation without resubmission.

The official MCP SDK is exercised with an in-memory client/server. Additional tests perform actual stdio initialization/tool discovery and local TLS SMTP/IMAP authentication/trust/failure/disconnection. Those tests **explicitly skip only when their independent environment probes detect restricted Node child pipes or forbidden loopback sockets**. They must run without skips on an unrestricted Linux host before release. The reviewer CLI must reject piped input. Positive human-terminal approval and isolated-key deployment remain manual release checks.

## Before connecting a mailbox

Test TLS and authentication on a dedicated test account. Check provider-specific STARTTLS, alias permissions, Drafts and Sent synchronization, folder moves and expiry of signed approvals. Verify that only the reviewer can access the private key. The Docker smoke test checks startup with an empty profile list. It does not cover volume ownership, mailbox access or reviewer isolation.

Implemented limitations and deferred functionality:

- Only local stdio transport. Streamable HTTP is deferred; no public listener is exposed.
- A clean install exposes six profile/discovery tools; restart the MCP process after adding its first profile to enable mailbox tools. Reading/drafting works without a reviewer public key, but sending and deletion fail closed until it is installed.
- Discovery uses DNS only and does not test connectivity or TLS, fetch HTTP autoconfig, or authenticate. If published settings are unavailable, use verified explicit endpoint overrides and `test_connection`.
- No standalone binary. Node and Python are packaged in Docker; a future pure TypeScript adapter could replace the helper.
- Attachments/MIME are buffered within limits. Large-file streaming is deferred.
- Cross-folder indexing is bounded and performed on demand. No incremental mailbox index or long-lived IMAP connection is maintained. Large history/thread scans can be incomplete or time out; incomplete send preflight fails closed.
- Missing-header thread links and reply status are heuristic and labeled. Similarity warnings currently use normalized subjects and prior contact, not semantic similarity. Opt-out matching is conservative keyword detection and may overblock or miss other phrasings.
- Drafts sync is best effort. An ambiguous APPEND is not retried automatically and may leave an orphan remote draft. Cleanup without UIDPLUS marks old copies Deleted without global expunging. If APPENDUID is unavailable, a successful append is reported with missing identifiers; the local draft is authoritative for the approval workflow.
- A known SMTP rejection locks the original draft. Prepare a new, reviewed draft after correcting the cause. An uncertain send cannot be retried, even if Sent search is empty; operator Mailu-log reconciliation is required. This release does not provide a tool to clear uncertain send state.
- SMTP accepts some recipients and rejects others as permitted by SMTP; the returned acceptance list and audit metadata distinguish them. No automatic resend to rejected recipients occurs.
- No opt-out semantic classifier, anti-virus scanning, retention scheduler, or unattended bulk sending.

These limitations and unpassed integration checks prevent a claim of production readiness.
