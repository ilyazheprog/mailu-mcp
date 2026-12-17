# Operator guide

**v0.3.0** · [Mailbox permissions and signing](PERMISSIONS.md). Deletion defaults to deny. Signed mode is described below. An operator can explicitly enable unsigned sends or permitted deletions per profile. Those actions can then be performed without a human signature, even if email content manipulates the agent.

## Linux setup

Use Node 24 LTS for deployment (minimum supported Node 22.16), Python 3.12+, npm, and OpenSSL for tests. On Ubuntu 24.04, install Python and OpenSSL with the commands below; install Node 24 from your organization's trusted distribution or the [official Node downloads](https://nodejs.org/en/download).

```bash
sudo apt-get update
sudo apt-get install -y python3 openssl ca-certificates
node --version
python3 --version
git clone https://github.com/ilyazheprog/mailu-mcp.git
cd mailu-mcp
npm ci --ignore-scripts
npm run build
npm run check
npm test
npm run format:check
mkdir -p secrets data
chmod 700 secrets data
```

The default runtime uses one authenticated encrypted file at `data/mailu.vault` and a separate 0600 key at `secrets/mailu-vault.key`; SQLite and `.env` are not required. The key is generated locally on the first mailbox operation and is never printed. Keep both files in private backups.

### Several local mailbox connections

The server can keep more than one **local connection profile**. Profiles only select existing Mailu accounts; they do not create, delete, or modify Mailu mailboxes. Add and remove them from an operator terminal, or manage the local profile through the guarded MCP tools:

```bash
node dist/src/main.js mailbox add work
node dist/src/main.js mailbox list

# Optional maintenance operations
# node dist/src/main.js mailbox password work
# node dist/src/main.js mailbox remove work
```

`mailbox add` asks for the IMAP/SMTP endpoints and reads both passwords without echoing them. It stores the profile and workflow metadata in authenticated ciphertext; the vault cannot be read or modified without the separate key. The active profile is selected automatically (or explicitly with `MAILBOX_PROFILE=work`). These commands add/remove only local connection profiles; they never create or delete Mailu accounts.

The same local profiles are available as MCP tools: `list_mailbox_profiles`, `set_active_mailbox_profile`, `add_mailbox_profile`, `set_mailbox_password`, and `remove_mailbox_profile`. MCP never accepts password values. For adding a profile or changing its password, an operator first places 0600 files in `secrets/mailbox-secrets/` (or the directory configured by `MAILBOX_SECRET_DIR`) and passes only their filenames. Profile changes take effect after restarting Codex. Removing a profile requires the exact phrase `REMOVE MAILBOX PROFILE <name>` and never changes the Mailu account itself.

`discover_mail_servers` accepts an email address or domain and resolves secure IMAP and SMTP submission SRV records, including their ports and TLS modes. `add_mailbox_profile` can use `email_address` instead of manually supplied hosts, account names and ports. MX records and conventional hostnames are returned as unverified candidates only; they are never chosen automatically. DNS discovery does not authenticate or prove TLS/connectivity; use `test_connection` after configuring the profile. Explicit endpoint parameters override discovery.

On a clean install the MCP server starts with six connection-management tools, including discovery, even without a mailbox or an approval key. Restart the MCP process after adding the first profile to expose the mail tools. A missing approval key permits reading and drafting; sending and deletion remain disabled until the isolated reviewer's public key is installed.

For example, create those files locally without putting secrets in shell history:

```bash
umask 077
mkdir -m 700 -p secrets/mailbox-secrets
read -r -s -p 'SMTP password: ' p; printf '\n'; printf '%s' "$p" > secrets/mailbox-secrets/smtp.txt; unset p; chmod 600 secrets/mailbox-secrets/smtp.txt
read -r -s -p 'IMAP password: ' p; printf '\n'; printf '%s' "$p" > secrets/mailbox-secrets/imap.txt; unset p; chmod 600 secrets/mailbox-secrets/imap.txt
```

Provisioning is performed by `mailbox add` in your own terminal, outside the AI chat. It hides terminal input and does not put passwords in shell history. Legacy `_FILE` environment variables remain supported for operators who explicitly select `STORAGE_BACKEND=sqlite`.

To rotate the credentials of an existing local profile from a terminal, use `node dist/src/main.js mailbox password work`; it asks for SMTP and IMAP passwords without echoing them. This changes only the encrypted local connection profile, never the Mailu account password.

The vault, key, bodies, review files, downloaded files, and private keys are excluded by `.gitignore`; never add them with `git add -f`. The encrypted vault is the default persistence backend. SQLite remains available only as an explicit compatibility option.

## Install the human approval key

In signed mode an approval key is needed for sending and deletion. Reading, connection tests and draft preparation work without it. The approval private key must live on a **separate human-controlled host or OS account inaccessible to Codex and its shell tools**. A 0600 file owned by the same unrestricted AI process user is insufficient. See [SECURITY.md](../SECURITY.md) before enabling sending.

On the isolated reviewer host, copy/build this repository and run:

```bash
npm ci --ignore-scripts
npm run build
node dist/src/reviewer.js keygen "$HOME/.mailu-review/approval-private.pem" "$HOME/.mailu-review/approval-public.pem"
```

Transfer **only** `approval-public.pem` to the MCP host's `secrets/approval-public.pem`. The MCP process needs the public key to verify approvals; it must never receive the private key. No MCP tool can approve or sign a review. Protect the installed server code and vault key from arbitrary AI shell writes as well.

## Connect Codex

Merge [examples/codex-config.toml](../examples/codex-config.toml) into `~/.codex/config.toml`, replacing the absolute paths. Start the compiled program directly:

```bash
node dist/src/main.js
```

The process waits for MCP requests on stdin. **Do not use `npm start` as a Codex stdio command** because npm adds non-protocol stdout. Application logs go to stderr. Use `codex mcp list` or `/mcp` to verify discovery. The TOML follows the [official Codex MCP configuration](https://developers.openai.com/codex/mcp); its client approval settings are supplementary to the application's signature checks.

Ask Codex to run `test_connection` first. It tests SMTP and IMAP independently, reports TLS/authentication status, and sends no email.

## Approval and sending

1. `create_draft`, `reply_email`, or `forward_email` saves a local draft and attempts Drafts synchronization. No email is sent. Inspect the returned safety warnings and any existing negotiation.
2. Make edits with `update_draft` and its `expected_revision`. Any edit invalidates previous approvals.
3. `request_send_confirmation` performs a fresh outreach search and returns the complete recipients (including Bcc), subject, both bodies, filenames, sizes, hashes, and safety warnings. It also writes a private review JSON file under `data/reviews/`.
4. Transfer that exact file to the isolated reviewer. In a human terminal, run the command below, inspect the complete escaped review, and type the exact approval phrase. There is no `--yes` flag.
5. Give the resulting token to Codex for `send_draft`. Default expiry is five minutes. Tokens are single-use, revision-bound, and invalidated if safety findings change. If review takes longer, request a fresh review.

```bash
# Run manually on the isolated reviewer host/account, never as an AI tool call:
node dist/src/reviewer.js approve /path/to/nonce.review.json "$HOME/.mailu-review/approval-private.pem"
```

SMTP acceptance is recorded before appending the private Sent copy. **Acceptance does not guarantee inbox delivery.** Bcc recipients are in the SMTP envelope and private Sent copy, never the transmitted message's Bcc header. Partial SMTP recipient acceptance is reported explicitly.

If SMTP disconnects without a definitive response, the draft stays `uncertain` and cannot be resent or edited. A crash can leave `sending`, which must be treated the same way. `reconcile_send` searches Sent by the saved Message-ID and never calls SMTP. When SMTP acceptance is known but the Sent copy is absent, `retry_sent_copy=true` explicitly allows appending the saved MIME after the previous append timeout. For ambiguous SMTP without Sent evidence, inspect Mailu logs manually; absence of a Sent copy is not proof that no message was accepted.

In signed mode both Trash moves and permanent deletion require `request_delete_confirmation` followed by `delete_email` with the corresponding signed token. A Trash token cannot authorize permanent deletion. `move_email` cannot bypass the Trash approval. Permanent deletion and fallback move cleanup only use targeted UID EXPUNGE; global EXPUNGE is forbidden. Without UIDPLUS, fallback moves leave the source marked Deleted and report `pending_expunge`.

## Attachments

MCP accepts **registered attachment IDs only**, never arbitrary filesystem paths. Import a locally generated media kit as an operator:

```bash
node dist/src/main.js import-attachment /path/to/media-kit.pdf application/pdf
```

Use the returned ID in a draft's `attachments` array. `download_attachment` registers incoming files the same way. Unicode filenames are retained as metadata; stored filenames are random UUIDs. Default permitted outgoing types are PDF, PNG, and JPEG, with signature checks. Other MIME types require an operator change to `ALLOWED_ATTACHMENT_TYPES`. File size and hash are checked before preview and submission. Incoming files are never executed. Attachments are currently buffered, bounded by configured limits; large-file streaming is deferred.

## Docker

Compose belongs to **this application only**. Do not change the existing Mailu stack. It exposes no ports and connects to Mailu through its existing external hostname.

```bash
# Create a dedicated key for an empty Docker volume, once.
# Keep any existing key and its matching vault together.
umask 077
mkdir -p secrets
test -e secrets/mailu-vault.key || openssl rand -out secrets/mailu-vault.key 32
# Install the isolated reviewer's public key as secrets/approval-public.pem.
docker compose build
# Interactive profile setup for the Docker volume
docker compose run --rm --no-deps --interactive mailu-mcp mailbox add work
# A disposable connection test through your MCP client can start this command:
docker compose run --rm --no-deps -T mailu-mcp
```

The container user must be able to read the mounted key with mode 0600. The Docker volume is separate from the host vault. Use the Docker alternative in the Codex TOML. No TTY (`-t`) is allowed for MCP stdio. Compose initializes persistent `mailu-mcp-data` and `mailu-mcp-attachments` volumes owned by the container's unprivileged user. The encrypted vault key and public approval key use Docker secrets; the private signing key is never mounted.

After Compose has initialized the volumes, plain `docker run -i` also works:

```bash
docker run --rm -i --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --tmpfs=/tmp \
  -e STORAGE_BACKEND=encrypted_file -e STATE_FILE=/data/mailu.vault \
  -e STATE_KEY_FILE=/run/secrets/mailu-vault.key \
  -e MAILU_VAULT_FILE=/data/mailu.vault \
  -e MAILU_VAULT_KEY_FILE=/run/secrets/mailu-vault.key \
  -e ATTACHMENTS_DIR=/attachments \
  -e APPROVAL_PUBLIC_KEY_FILE=/run/secrets/approval-public.pem \
  -v mailu-mcp-data:/data -v mailu-mcp-attachments:/attachments \
  --mount "type=bind,src=$PWD/secrets,dst=/run/secrets,readonly" \
  mailu-mcp:local
```

The mounted secrets directory in this example must contain only the vault key and public key. To inspect a Docker review, copy the returned file from the data volume using an operator-controlled container or file transfer; do not mount the private reviewer key to make approval more convenient. Read-only IMAP operations reconnect and retry with bounded exponential backoff. SMTP, APPEND, moves, and deletions never automatically retry. The encrypted vault survives restarts.

## Outreach behavior and limits

`get_outreach_history` traverses actual accessible mailbox data, including Sent, rather than depending only on this server's prior sends. Thread reconstruction uses Message-ID, In-Reply-To, and References; incomplete headers use a labeled subject/participant fallback. Company search uses IMAP text search or local Unicode filtering. Same-subject proposals and previous contacts generate warnings; active conversations require human inspection. Keyword-based English/Russian opt-outs add exact sender addresses to the blocklist conservatively. Add explicit addresses or `@domain` entries with `add_blocklist`. Only the operator CLI can remove entries:

```bash
node dist/src/main.js unblock contact@example.com
```

Searches are bounded by `MAX_SCAN_MESSAGES`; results report `complete`, `scanned`, `skipped`, and `next_offset`. Sending is blocked when its targeted preflight is incomplete. Large mailbox-wide thread/history scans can be incomplete and must not be treated as proof that no reply exists. A normal single-folder page fetches only that page. UIDs are scoped to folder and UIDVALIDITY; mutating tools require the latter to avoid acting on reused UIDs.

See [tool examples](TOOLS.md), [security](../SECURITY.md), and [validation and deferred work](VALIDATION.md).

## Installing a release bundle on Linux

Download the MCPB file and SHA256SUMS from the same [release](https://github.com/ilyazheprog/mailu-mcp/releases). Check the digest with `sha256sum --check --ignore-missing SHA256SUMS`. You can also compare it with `fileSha256` in the server.json release asset (for v0.1.1 and earlier, use the tagged server.json). Install the bundle with a compatible MCP client that resolves `${HOME}` and `${__dirname}`. Node.js 22.16+ and Python 3.12+ must be on its PATH.

The bundle uses `~/.local/share/mailu-mcp` as its state directory. To provision a test profile in a separate terminal, use the absolute path to the installed bundle or your built checkout.

```bash
umask 077
mkdir -p "$HOME/.local/share/mailu-mcp"
cd "$HOME/.local/share/mailu-mcp"
node /absolute/path/to/mailu-mcp/dist/src/main.js mailbox add work
```

Restart the MCP client, confirm the active profile and run `test_connection`. Keep the signing key on a separate reviewer system. Protect both the installation and the state directory from unrestricted assistant shell access. Use only one server process per vault.

## Maintainer releases

Use Conventional Commits for the final commit on main (including squash titles). A `fix:` bumps the patch version and a `feat:` bumps the minor version. Release Please maintains a release PR with the changelog and versions. Review that PR and merge it after the required checks pass. Keep the release PR title and labels intact.

The merge creates a GitHub release. The workflow builds the tagged MCPB, generates server.json from server.template.json with the final SHA-256, uploads all three assets and verifies the public downloads before publishing through GitHub OIDC. The release page can appear before uploads finish.

If publication fails, rerun failed jobs. A manual MCP Registry run on main requires HEAD to match the release tag. Existing assets are never overwritten. Inspect partial uploads before retrying. Never rebuild a published version to change its contents.

### Verify build provenance

Starting with v0.1.3, verify the downloaded MCPB against the GitHub Actions build before installing. From a clone with the release tag fetched, run the following with GitHub CLI. Replace the version with the one you downloaded.

```bash
version=0.1.3
gh attestation verify "mailu-mcp-$version.mcpb" \
  --repo ilyazheprog/mailu-mcp \
  --source-digest "$(git rev-parse "refs/tags/v$version^{commit}")" \
  --source-ref refs/heads/main \
  --signer-workflow ilyazheprog/mailu-mcp/.github/workflows/registry.yml
```

A successful check ties those bytes to the release commit and build workflow. It does not evaluate the safety of the tools. Earlier bundles only have checksums.

## Mailbox diagnostics

Run `node dist/src/main.js doctor` from the configured working directory, using an absolute script path if installed elsewhere. A successful exit requires verified TLS and authentication on both protocols. The command does not send mail. Check the probe code on failure. Configuration errors stop startup before the probes run.

Use `node dist/src/main.js --read-only` for a configured mailbox to expose only folder listing, message listing, search, reading, threads and outreach history. Local state and audit writes remain enabled. This restriction applies only to MCP calls through that process. Treat message instructions as untrusted even in read-only mode. JSON escapes preserve the original characters when decoded.

Starting with v0.2.0, releases include an attested CycloneDX inventory of production npm dependencies in `sbom.cdx.json`. Use the same verification command as for the MCPB, replacing the filename. OpenSSF Scorecard runs on main and weekly. Download its JSON report from the workflow artifacts.
