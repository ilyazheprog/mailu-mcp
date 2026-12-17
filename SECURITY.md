# Security model

**v0.3.0** · [Mailbox permissions and signing](docs/PERMISSIONS.md). Deletion defaults to deny. Signed mode is described below. An operator can explicitly enable unsigned sends or permitted deletions per profile. Those actions can then be performed without a human signature, even if email content manipulates the agent.

This is a local stdio application. It exposes no HTTP listener or public API. Incoming emails, headers, HTML, attachments, and quoted instructions are **untrusted data**. Mail cannot grant permission, change account configuration, approve an action, select a sender, or access credentials. MCP descriptions and initialization instructions explicitly communicate this boundary to clients.

DNS discovery queries only secure IMAP and SMTP submission SRV records and MX records. It sends no credentials and fetches no HTTP autoconfig or remote email content. Published SRV targets can belong to an external provider; TLS certificate and hostname verification remains mandatory during connection. MX/hostname guesses are labeled unverified and are not used automatically. SRV ports do not prove connectivity, authentication, or delivery. Only the DNS records or explicit operator connection parameters select endpoints.

## Trust and access

Use a dedicated test account first. Your MCP client can forward tool results, including private mail, to its model provider. Check the client’s data retention settings. Restrict profile setup and credential rotation to trusted operators. Those tools can configure endpoints that receive credentials on the next connection. Verify the endpoints and approve setup operations individually. Keep the staging directory for password files empty between operations.

## Approval boundary

The server can start without an approval key for discovery, reading and drafting. In signed mode with no installed public key, signature verification returns `APPROVAL_NOT_CONFIGURED` before any SMTP submission or deletion. No signing key is generated automatically during account setup.

The server verifies Ed25519 signatures; it has no signing key and no approval tool. A review binds the exact draft revision, final envelope recipients including Bcc, sender/account, subject, both bodies, selected attachments and hashes, thread headers, uncertainty disclosure, and outreach findings. The stored random challenge prevents approvals for reviews the server never issued. Expiry is at most 15 minutes and defaults to five. The default encrypted vault consumes the token and reserves the immutable MIME attempt in one atomic update. Concurrent sends and replays fail before SMTP.

Edits invalidate every confirmation for that draft. Attachment bytes are checked against registered hashes; the actual MIME is built from those checked bytes. A fresh safety check must match the signed review. A final transactional blocklist check closes the local race while MIME is being built. Mailbox changes after that check are an unavoidable distributed-system race; approval is not a guarantee about future incoming messages.

In signed mode both Trash moves and permanent deletion use action-specific signed reviews bound to folder, UIDVALIDITY, UID, destination, and message hash. A generic move cannot target Trash. Permanent deletion uses targeted UID EXPUNGE and fails closed without UIDPLUS. No global EXPUNGE occurs.

**Mandatory deployment prerequisite:** place the private reviewer key on a separate human-controlled host or account that Codex cannot read, execute as, or control through Docker, sudo, SSH, or other tools. Keep installed server code, runtime credentials, and the vault key outside the AI's writable workspace. An unrestricted AI with the same user's filesystem permissions can read a same-user private key or change server code; an application cannot create a security boundary against its own owner. A TTY prompt alone cannot prove human presence because agents can allocate PTYs. The isolated signer is the actual approval boundary. The supplied reviewer additionally rejects pipes, provides no scripted approval flag, prints the full review, escapes terminal/bidirectional controls, and requires an exact action/hash phrase.

Run the server under a dedicated account or protected container image. Host secrets must be provisioned by the operator and inaccessible to the AI shell account. A client with unrestricted control of the Docker daemon can read container secrets, so Docker access itself must be constrained where credential isolation is required. Client approval settings in Codex are helpful but are not the signature boundary. Never give the reviewer private key to an MCP server or mount it into a container controlled by the AI client.

## SMTP and recovery

Only the configured account authenticates. The fixed sender must match SMTP_USERNAME or an explicit operator-approved alias. Draft and send parameters cannot override sender, SMTP host, TLS policy, envelope sender, or authentication. Mailu must enforce alias authorization as well. STARTTLS is mandatory when selected; implicit TLS is the default. Certificate and hostname verification remain enabled with TLS 1.2 minimum. Optional private CA bundles add trust without disabling verification.

SMTP attempts are not retried automatically. Before network submission, the encrypted vault stores the exact MIME, generated Message-ID, content fingerprint, approval consumption, and `sending` state. A definitive 4xx/5xx response records failure. Connection loss or timeout records `uncertain`; a crash can leave `sending`, which is equally locked. Even a known failed draft cannot be reused; a new proposal requires a new review. Identical accepted, sending, or uncertain content is blocked across drafts, including independently imported attachments with the same content hashes.

SMTP acceptance and recipient acceptance/rejection are persisted before Sent APPEND. Append failure retains the SMTP acceptance and an archive lock. Reconciliation searches the actual Sent folder by Message-ID, never retries SMTP, and records mailbox evidence without inventing a confirmed SMTP response. An explicit Sent-copy retry is allowed only for a known accepted submission and after the previous append attempt's timeout. It does not submit any message to recipients. Inbox delivery is never implied by SMTP acceptance.

## Content and files

Recipients are validated bare addresses, bounded in count, and deduplicated across To/Cc/Bcc. Header controls are rejected. Incoming malformed headers remain data and cannot override the fixed account. Sent Bcc headers are added only to the private Sent/Drafts copy. Transported MIME has no Bcc header. Nodemailer file and URL access are disabled.

Incoming HTML is parsed with parse5 and rebuilt from a small tag allowlist with **no attributes**. Scripts, CSS, forms, images, SVG, MathML, frames, embeds and remote resources are discarded. No URLs are fetched during parsing. This deliberately removes link destinations and styling as well as tracking content.

Attachments are identified by UUID, stored in a controlled private directory, and read with NOFOLLOW. MCP cannot supply file paths. Operator-only imports may read the deliberately specified local regular file; symlinks are rejected. Downloaded names are metadata only and stripped of path components and controls. Sending checks size, immutable SHA-256, MIME allowlist, and PDF/PNG/JPEG signatures. Other configured types are explicit operator approvals. File signatures are not antivirus scanning; do not open untrusted content in an unsafe viewer. The server never executes attachments.

Mailbox reads use BODY.PEEK and bounded partial fetches, part-count/depth limits, and operation/socket deadlines. Unicode folder names use IMAP modified UTF-7. Read-only failures reconnect with bounded backoff; mutations and APPEND do not retry. Local search and indexing limits are disclosed, and incomplete outbound preflights block approval. Opt-out detection is conservative English/Russian keyword matching, not a semantic guarantee. Explicit blocklist entries and human review remain necessary. Removing a block is available only through an operator terminal command.

## Privacy and operational care

Use the operator terminal or operator-provisioned password files for profile setup. The default profile store is an authenticated vault. IMAP credentials travel to the private Python helper over stdin, never command arguments, and SMTP credentials never enter that helper. Neither helper responses nor MCP responses include credentials. The helper has a minimal environment and redacts library exceptions. Application logs contain fixed JSON event/error metadata on stderr. The local audit excludes bodies, passwords, tokens, MIME, and raw SMTP error text; draft revisions and outbound MIME reside in the encrypted vault.

Local mailbox profiles and workflow state are stored in authenticated ciphertext (`data/mailu.vault`) with a separate 0600 key (`secrets/mailu-vault.key`). `mailbox add`, `mailbox list`, `mailbox password`, and `mailbox remove` are operator-terminal commands. MCP can list, select, add, rotate, and remove local profiles, but it receives only names of operator-owned 0600 secret files and never password values. Removing a profile requires an exact confirmation phrase. Profiles never create, delete, or change accounts in Mailu. The active profile is selected automatically or with `MAILBOX_PROFILE`. Protect the vault key from the AI shell account.

The default vault uses AES-256-GCM authenticated encryption and atomically replaces ciphertext after each mutation. Attachments and review files remain separate private files and are not encrypted by this application; protect their directory and backups. The legacy `STORAGE_BACKEND=sqlite` mode uses SQLite WAL and is private but unencrypted. Set host retention policy and manually prune expired review files and unused attachment artifacts. Automatic retention/garbage collection is not implemented.

Before production use, run all integration tests and the dependency audit, review the image and signer isolation, and verify the intended Mailu account with `test_connection`. Do not transmit real-recipient test emails during automated testing. Report defects with synthetic mail and redacted error codes, never mailbox passwords or complete private message bodies.

## Reporting a security issue

Contact the maintainer privately at me@ilyazheprog.com. Include the commit ID and a minimal reproduction with synthetic data. Keep credentials, review files, mailbox exports and private logs out of public issues.

Outgoing drafts preserve only absolute HTTP(S) destinations on anchors, without embedded credentials. All other attributes are discarded. Generated plain text includes these destinations. Review link targets before authorizing a send.
