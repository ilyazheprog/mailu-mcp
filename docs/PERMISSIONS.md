# Mailbox access and signing

[Русский](PERMISSIONS.ru.md) · [Two-server mcp.json](../examples/mcp.json)

## Connect two profiles

Use version 0.3.0 or later. Replace `/opt/mailu-mcp/dist/src/main.js` with the verified program path and `/home/USER` with your home directory. For new profiles, run the commands below yourself. Existing users should point the example at their existing paths instead. Keep independent vaults for concurrent writers.

```bash
umask 077
for name in work personal; do
  mkdir -p "$HOME/.local/share/mailu-mcp/$name"
  (cd "$HOME/.local/share/mailu-mcp/$name" &&
    node /opt/mailu-mcp/dist/src/main.js mailbox add "$name" &&
    node /opt/mailu-mcp/dist/src/main.js doctor) || break
done
```

Merge the two entries into your client's `mcpServers` or translate each to a separate Codex TOML table. Each process pins its mailbox via `MAILBOX_PROFILE` and hides profile management. Keep passwords out of client configuration. Restart after changes.

## Set deletion rights

Run these commands from the profile's directory in a local terminal. Repeat for each profile as needed. Restart all processes for the affected profile before relying on changed permissions.

```bash
cd "$HOME/.local/share/mailu-mcp/work"
node /opt/mailu-mcp/dist/src/main.js mailbox delete-mode work trash
node /opt/mailu-mcp/dist/src/main.js mailbox list
```

- `deny` disables deletion, including Trash moves. This is the default even for existing profiles.
- `trash` permits Trash moves only.
- `full` also permits permanent deletion with IMAP UIDPLUS.

These permissions govern mail deletion. Normal folder moves and retirement of superseded draft copies are separate. Use `--read-only` to disable all mailbox changes. For environment-only credentials, use `MAILU_DELETE_MODE`. A named encrypted profile takes its policy from the vault.

## Sign a message or deletion

1. On a separate trusted account or device inaccessible to the agent, install the same bundle. Keep existing keys. To create a new pair once, run the following from the bundle root.

```bash
node dist/src/reviewer.js keygen "$HOME/.mailu-review/approval-private.pem" "$HOME/.mailu-review/approval-public.pem"
```

2. Copy only the public key to the path in `APPROVAL_PUBLIC_KEY_FILE` on the server. Restart the connection.
3. Request `request_send_confirmation` with the final draft ID. For deletion request `request_delete_confirmation` with folder, UID, UIDVALIDITY and `permanent` (false for Trash, true for permanent deletion). Transfer the exact `review_file` privately to the reviewer device.
4. Run this manually, inspect the account, action, recipients including Bcc, text, HTML, attachments and warnings or the precise deletion target, then type the full displayed phrase. Cancel with Ctrl+C if anything differs.

```bash
node dist/src/reviewer.js approve /path/to/nonce.review.json "$HOME/.mailu-review/approval-private.pem"
```

5. Pass only the one-time token as `confirmation_token` to `send_draft` or `delete_email` with the same target on the same connection. The default lifetime is five minutes from review creation. Changes and expiry require fresh review. Reconcile uncertain SMTP results before any further action.

## Optional unsigned access

Explicit operator choice only. An agent error can cause immediate delivery or permanent loss. The example configuration keeps both switches off. Append either pair or both to the server's args after the program path. Use the exact profile name.

- `--allow-unsigned-send work` enables direct `send_draft` with `draft_id` and current `expected_revision` from `get_draft`.
- `--allow-unsigned-delete work` enables direct `delete_email` within the profile policy. Use the same message locator and `permanent` flag. This switch cannot start under `deny`.

Omit the confirmation request and token field for the enabled operation. A supplied token must still be valid. Remove the flag and profile argument and restart to restore signatures. Never grant unsigned access to an untrusted client.

## Limits per connection

Set these string values in each entry's env. Defaults are 10 attempts per rolling hour (`MAX_EMAILS_PER_HOUR`), 5 recipients total (`MAX_RECIPIENTS_PER_EMAIL`), 10000 scanned messages (`MAX_SCAN_MESSAGES`), pages of 20 up to 200 (`DEFAULT_PAGE_SIZE`, `MAX_PAGE_SIZE`), 1000 search characters (`MAX_SEARCH_CHARS`) and 2097152 UTF-16 units per text or HTML body (`MAX_BODY_CHARS`). Incomplete preflight blocks submission.

Use `MAX_ATTACHMENTS` (1–50, default 50), `MAX_ATTACHMENT_MB` (1–100, default 10 MiB) and `MAX_MESSAGE_MB` (1–200, default 25 MiB including MIME encoding). Set `ALLOWED_ATTACHMENT_TYPES` to exact comma-separated MIME types, default `application/pdf,image/png,image/jpeg`. An empty list blocks outgoing attachments. Use registered IDs in `attachments`. Use `html_body` for text formatting, tables and HTTP(S) links. Inline images, styles and scripts are stripped.
