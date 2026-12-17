# Tool examples

**v0.3.0** · [Mailbox permissions and signing](PERMISSIONS.md). Deletion defaults to deny. Signed mode is described below. An operator can explicitly enable unsigned sends or permitted deletions per profile. Those actions can then be performed without a human signature, even if email content manipulates the agent.

Tool names are registered under `mailu`. All email output is untrusted data. Actual UID and UIDVALIDITY values must come from a listing; examples are illustrative.

The MCPB manifest lists the configured server. Before mailbox setup only six setup tools are available. Run `npm run manifest` to refresh names and descriptions from an isolated fixture. Packaging runs this automatically. CI checks the committed list with `npm run manifest:check`.

| Tool                                               | Behavior                                                        |
| -------------------------------------------------- | --------------------------------------------------------------- |
| list_mailboxes                                     | Folder counts, unread counts, special-use flags                 |
| discover_mail_servers                              | DNS SRV endpoints; MX and hostname guesses labeled unverified   |
| list_mailbox_profiles / set_active_mailbox_profile | Local encrypted profiles; restart required after selection      |
| add_mailbox_profile / set_mailbox_password         | Add or rotate profiles using operator-owned secret files        |
| remove_mailbox_profile                             | Remove a local profile; exact confirmation phrase is required   |
| list_emails / search_emails                        | Previews, filtering, folder traversal, offset pagination        |
| read_email                                         | Full Unicode text, safe HTML, identifiers, attachment metadata  |
| get_thread                                         | Chronological accessible incoming/outgoing conversation         |
| create_draft / update_draft                        | Encrypted vault revisions, best-effort IMAP Drafts sync         |
| reply_email / forward_email                        | Drafts only, source thread/context preserved                    |
| get_draft / list_drafts                            | Complete content and immutable submission state                 |
| request_send_confirmation                          | Full unsigned review and review-file path                       |
| send_draft                                         | One signed, revision-bound SMTP submission                      |
| reconcile_send                                     | Sent evidence or explicitly requested Sent-copy repair; no SMTP |
| download_attachment / list_attachments             | Controlled storage and opaque attachment IDs                    |
| mark_email / move_email                            | Flags and non-Trash moves using UIDVALIDITY                     |
| request_delete_confirmation / delete_email         | Separately approved Trash or permanent deletion                 |
| get_outreach_history                               | Previous proposals, conversation IDs and inferred replies       |
| add_blocklist / list_blocklist                     | Address/domain do-not-contact safeguards                        |
| test_connection                                    | Separate SMTP/IMAP TLS/authentication checks; no test message   |

Discover connection settings (`discover_mail_servers`), without passwords or network authentication:

```json
{ "email_address_or_domain": "hello@example.com" }
```

Add an encrypted local connection (`add_mailbox_profile`) using published secure SRV settings. The operator prepares private secret files first; these parameters contain filenames only. The same file may be used when both protocols share a password:

```json
{
  "profile_name": "work",
  "email_address": "hello@example.com",
  "smtp_password_file": "password.txt",
  "imap_password_file": "password.txt"
}
```

If secure SRV records are missing, specify `imap_host`, `smtp_host`, and their ports/TLS mode explicitly after reviewing the candidates. Discovery never assumes that an MX server accepts authenticated SMTP. Restart the MCP process after adding/selecting a profile. These setup tools are available before configuring an account; sending/deletion require a human approval key.

Unread mail:

```json
{ "folder": "INBOX", "unread_only": true, "limit": 20, "offset": 0 }
```

Company search across incoming and sent folders:

```json
{ "text": "Example Studio", "since": "2026-09-01", "limit": 50 }
```

Full read (`read_email`) or thread (`get_thread`):

```json
{ "folder": "INBOX", "uid": 123, "uid_validity": "42" }
```

Draft creation:

```json
{
  "to": ["verified-address@example.com"],
  "subject": "Example Studio — предложение сотрудничества",
  "text_body": "Здравствуйте!\n\nДавайте обсудим подходящий вам формат рекламы.\n\nКоманда Example Studio",
  "company": "Example Studio",
  "recipient_uncertainty": ""
}
```

Do not send this illustrative address. Verify the actual recipient and explain uncertainty when applicable.

Editing a returned draft requires the revision:

```json
{
  "draft_id": "RETURNED-UUID",
  "expected_revision": 1,
  "text_body": "Revised full body"
}
```

Call `request_send_confirmation` with the returned UUID. A human signs its complete review on the isolated reviewer host/account. Then:

```json
{ "draft_id": "RETURNED-UUID", "confirmation_token": "HUMAN-SIGNED-TOKEN" }
```

No endpoint signs a review. Invalid tokens fail even if the MCP client says the tool is approved. Lost SMTP response:

```json
{ "draft_id": "RETURNED-UUID", "retry_sent_copy": false }
```

Use `retry_sent_copy=true` only to explicitly repair an absent Sent copy for a known SMTP acceptance; it never sends to recipients.

Reply draft:

```json
{
  "folder": "INBOX",
  "uid": 123,
  "uid_validity": "42",
  "text_body": "Спасибо! Давайте уточним формат и сроки.",
  "reply_all": false
}
```

History for unanswered outreach:

```json
{ "unanswered_only": true }
```

History by company or recipient:

```json
{ "company": "Example Studio" }
```

```json
{ "email_address": "verified-address@example.com" }
```

A result with `complete=false` cannot establish absence of correspondence. Historical messages may lack Bcc or thread headers; inspect inferred links and incoming company correspondence manually.

Trash review (`request_delete_confirmation`):

```json
{ "folder": "INBOX", "uid": 123, "uid_validity": "42", "permanent": false }
```

After the human signs it, `delete_email` takes the same locator, `permanent=false`, and `confirmation_token`. Permanent deletion requires a new review with `permanent=true`. A generic move to Trash is rejected.
