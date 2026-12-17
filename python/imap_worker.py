"""Private stdio helper. Python's maintained IMAP/MIME libraries; no pip packages.

One operation per process. Input never appears in command arguments or logs.
The only stdout output is its private JSON response (not MCP).
"""

import base64
import email.policy
import hashlib
import imaplib
import json
import re
import ssl
import sys
from contextlib import suppress
from datetime import UTC, datetime
from email.parser import BytesParser
from email.utils import getaddresses, parsedate_to_datetime


class MailError(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message


def checked(result):
    if result[0] != "OK":
        raise MailError("IMAP_ERROR", "IMAP server rejected the operation.")
    return result[1]


def quote(value):
    if any(c in value for c in "\r\n\x00"):
        raise MailError("INVALID_INPUT", "Invalid IMAP string.")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def utf7_encode(value):
    output, pending = [], []

    def flush():
        if pending:
            output.append(
                "&"
                + base64.b64encode("".join(pending).encode("utf-16be"))
                .decode()
                .rstrip("=")
                .replace("/", ",")
                + "-"
            )
            pending.clear()

    for char in value:
        if " " <= char <= "~":
            flush()
            output.append("&-" if char == "&" else char)
        else:
            pending.append(char)
    flush()
    return "".join(output)


def utf7_decode(value):
    def decode(match):
        token = match.group(1)
        if not token:
            return "&"
        return base64.b64decode(token.replace(",", "/") + "=" * (-len(token) % 4)).decode(
            "utf-16be"
        )

    return re.sub(r"&([^-]*)-", decode, value)


def parse_list(item):
    line, literal = item if isinstance(item, tuple) else (item, None)
    match = re.match(rb'^\(([^)]*)\)\s+(?:NIL|"(?:[^"\\]|\\.)*")\s+(.+)$', line)
    if not match:
        raise MailError("MALFORMED_RESPONSE", "Malformed IMAP folder listing.")
    flags = match.group(1).decode("ascii").split()
    name = literal.decode("ascii") if literal is not None else match.group(2).decode("ascii")
    if name.startswith('"'):
        name = re.sub(r"\\(.)", r"\1", name[1:-1])
    return {"name": utf7_decode(name), "flags": flags}


def addresses(message, name):
    return [
        address.lower()
        for _, address in getaddresses([str(v) for v in message.get_all(name, [])])
        if address
    ]


def ids(value):
    return re.findall(r"<[^<>\s]+>", str(value or ""))


def parse_message(raw, folder, uid, validity, flags=(), metadata=False):
    message = BytesParser(policy=email.policy.default).parsebytes(raw)
    try:
        date = parsedate_to_datetime(str(message.get("Date", "")))
        if date.tzinfo is None:
            date = date.replace(tzinfo=UTC)
        date = date.astimezone(UTC).isoformat()
    except (ValueError, TypeError, OverflowError, IndexError):
        date = None
    result = {
        "folder": folder,
        "uid": uid,
        "uid_validity": validity,
        "subject": str(message.get("Subject", "")),
        "from": addresses(message, "From"),
        "to": addresses(message, "To"),
        "cc": addresses(message, "Cc"),
        "bcc": addresses(message, "Bcc"),
        "is_draft": "\\Draft" in flags,
        "reply_to": addresses(message, "Reply-To"),
        "date": date,
        "unread": "\\Seen" not in flags,
        "flagged": "\\Flagged" in flags,
        "message_id": (ids(message.get("Message-ID")) or [""])[0],
        "in_reply_to": (ids(message.get("In-Reply-To")) or [""])[0],
        "references": ids(message.get("References")),
        "raw_sha256": hashlib.sha256(raw).hexdigest(),
        "defects": len(message.defects),
    }
    if metadata:
        return result, []
    plain, html, attachments, binary = [], [], [], []
    # Iterative traversal bounds nesting and avoids walk() recursion on malformed MIME.
    stack, count = [(message, 0, False)], 0
    while stack:
        part, depth, parent_attachment = stack.pop()
        count += 1
        if count > 1000 or depth > 40:
            raise MailError(
                "MALFORMED_MESSAGE", "MIME nesting or part count exceeds the safety limit."
            )
        attachment = (
            parent_attachment
            or bool(part.get_filename())
            or part.get_content_disposition() == "attachment"
        )
        if part.is_multipart() and not attachment:
            stack.extend((p, depth + 1, False) for p in reversed(part.get_payload()))
            continue
        data = part.get_payload(decode=True)
        if data is None:
            data = part.as_bytes() if attachment else b""
        kind = part.get_content_type()
        if not attachment and kind in ("text/plain", "text/html"):
            charset = part.get_content_charset() or "utf-8"
            try:
                text = data.decode(charset, errors="replace")
            except LookupError:
                text = data.decode("utf-8", errors="replace")
            (plain if kind == "text/plain" else html).append(text)
        elif attachment or kind not in ("text/plain", "text/html"):
            attachment_id = str(len(attachments) + 1)
            attachments.append(
                {
                    "id": attachment_id,
                    "filename": part.get_filename() or "attachment",
                    "content_type": kind,
                    "size": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                }
            )
            binary.append(data)
    combined = "\n".join(plain + html)
    opt_out = bool(
        re.search(
            r"(?:do not|don't|stop|please stop)\s+(?:contacting|contact|emailing|email|sending|writing)|remove\s+(?:me|us|my address)\s+from|не\s+(?:пишите|связывайтесь|присылайте)|(?:удалите|исключите)\s+(?:меня|нас|мой адрес)|откажемся от дальнейших рассылок",
            combined,
            re.I,
        )
    )
    result.update(
        text_body="\n".join(plain),
        html_body="\n".join(html),
        attachments=attachments,
        has_attachments=bool(attachments),
        opt_out_detected=opt_out,
    )
    return result, binary


class Worker:
    def __init__(self, config, client=None):
        self.config = config
        self.client = client

    def connect(self):
        if self.client:
            return
        context = ssl.create_default_context(cafile=self.config.get("ca_file"))
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.client = imaplib.IMAP4_SSL(
            self.config["host"],
            self.config["port"],
            ssl_context=context,
            timeout=self.config["timeout"],
        )
        try:
            checked(self.client.login(self.config["username"], self.config["password"]))
        except imaplib.IMAP4.error:
            raise MailError("AUTH_FAILED", "IMAP authentication failed.") from None

    def folders(self, status=True):
        # Mailu/Dovecot returns special-use flags in LIST. Configured overrides are also supported.
        folders = [parse_list(item) for item in checked(self.client.list()) if item]
        folders = [
            folder
            for folder in folders
            if "\\noselect" not in [flag.lower() for flag in folder["flags"]]
        ]
        for folder in folders:
            folder.update(total_messages=0, unread_messages=0)
            if status:
                data = checked(
                    self.client.status(quote(utf7_encode(folder["name"])), "(MESSAGES UNSEEN)")
                )
                line = b" ".join(d for d in data if isinstance(d, bytes))
                folder["total_messages"] = int(
                    (re.search(rb"MESSAGES\s+(\d+)", line) or [None, b"0"])[1]
                )
                folder["unread_messages"] = int(
                    (re.search(rb"UNSEEN\s+(\d+)", line) or [None, b"0"])[1]
                )
        return folders

    def select(self, folder, validity=None, readonly=True):
        checked(self.client.select(quote(utf7_encode(folder)), readonly=readonly))
        data = self.client.response("UIDVALIDITY")[1]
        current = data[0].decode() if data and data[0] else ""
        if not current:
            raise MailError("MALFORMED_RESPONSE", "Mailbox did not report UIDVALIDITY.")
        if validity is not None and str(validity) != current:
            raise MailError(
                "STALE_UID", "Mailbox UIDVALIDITY changed; reload the message identifier."
            )
        return current

    def fetch(self, uid, header=False):
        # Partial BODY.PEEK bounds allocation even if RFC822.SIZE is inaccurate.
        limit = 131072 if header else self.config["max_message_bytes"]
        section = "HEADER" if header else ""
        result = checked(
            self.client.uid(
                "FETCH", str(uid), f"(UID FLAGS RFC822.SIZE BODY.PEEK[{section}]<0.{limit + 1}>)"
            )
        )
        literal = next((item for item in result if isinstance(item, tuple)), None)
        if literal is None:
            raise MailError("EMAIL_NOT_FOUND", "Email UID no longer exists.")
        prefix, raw = literal
        actual_uid = re.search(rb"\bUID\s+(\d+)", prefix)
        if not actual_uid or int(actual_uid[1]) != int(uid):
            raise MailError("MALFORMED_RESPONSE", "IMAP returned a different UID.")
        if len(raw) > limit:
            raise MailError(
                "MESSAGE_TOO_LARGE", "Email or header exceeds the configured size limit."
            )
        flags = (
            (re.search(rb"FLAGS\s+\(([^)]*)\)", prefix) or [None, b""])[1].decode("ascii").split()
        )
        return raw, flags

    def read(self, params, download=False):
        validity = self.select(params["folder"], params.get("uid_validity"))
        raw, flags = self.fetch(params["uid"])
        message, binaries = parse_message(raw, params["folder"], params["uid"], validity, flags)
        if download:
            position = next(
                (
                    i
                    for i, item in enumerate(message["attachments"])
                    if item["id"] == params["attachment_id"]
                ),
                None,
            )
            if position is None:
                raise MailError("ATTACHMENT_NOT_FOUND", "Attachment ID does not exist.")
            if len(binaries[position]) > self.config["max_attachment_bytes"]:
                raise MailError("ATTACHMENT_TOO_LARGE", "Attachment exceeds the configured limit.")
            return {
                "metadata": message["attachments"][position],
                "data": base64.b64encode(binaries[position]).decode(),
            }
        return message

    def search(self, params, headers=False):
        folders = (
            [params["folder"]]
            if params.get("folder")
            else [folder["name"] for folder in self.folders(False)]
        )
        messages, scanned, skipped, complete = [], 0, 0, True
        page_next = None
        for folder in folders:
            validity = self.select(folder)
            criteria, local = ["NOT", "DELETED"], {}
            if params.get("unread_only"):
                criteria.append("UNSEEN")
            for field in ("since", "before"):
                if params.get(field):
                    try:
                        value = datetime.strptime(params[field], "%Y-%m-%d").strftime("%d-%b-%Y")
                    except ValueError:
                        raise MailError("INVALID_INPUT", "Dates must use YYYY-MM-DD.") from None
                    criteria.extend([field.upper(), value])
            for field in ("from", "to", "subject", "text", "message_id"):
                if not params.get(field):
                    continue
                value = params[field]
                if not value.isascii():
                    local[field] = value.casefold()
                elif field == "message_id":
                    criteria.extend(["HEADER", "Message-ID", quote(value)])
                elif field == "to":
                    criteria.extend(
                        ["OR", "OR", "TO", quote(value), "CC", quote(value), "BCC", quote(value)]
                    )
                else:
                    criteria.extend([field.upper(), quote(value)])
            data = checked(self.client.uid("SEARCH", None, *(criteria or ["ALL"])))
            uids = [int(uid) for uid in (data[0] or b"").split()][::-1]
            # For a server-filtered single-folder page, fetch only that page; reading
            # a normal inbox listing must not require downloading the whole mailbox.
            paged = len(folders) == 1 and not local and not headers
            if paged:
                offset, limit = params.get("offset", 0), params.get("limit", 20)
                page_next = offset + limit if offset + limit < len(uids) else None
                uids = uids[offset : offset + limit]
            remaining = self.config["max_scan"] - scanned
            if len(uids) > remaining:
                complete = False
                uids = uids[: max(0, remaining)]
            for uid in uids:
                scanned += 1
                try:
                    raw, flags = self.fetch(uid, headers and not local)
                    message, _ = parse_message(
                        raw, folder, uid, validity, flags, headers and not local
                    )
                    if any(
                        value
                        not in (
                            " ".join(message.get(field, []))
                            if field in ("from", "to")
                            else (
                                str(message.get("text_body", ""))
                                + str(message.get("html_body", ""))
                                if field == "text"
                                else str(message.get(field, ""))
                            )
                        ).casefold()
                        for field, value in local.items()
                    ):
                        continue
                    if not headers:
                        message["preview"] = re.sub(r"\s+", " ", message.get("text_body", ""))[:200]
                        # Search/list results contain previews, never entire bodies or attachment bytes.
                        message.pop("text_body", None)
                        message.pop("html_body", None)
                    messages.append(message)
                except MailError as error:
                    if error.code not in (
                        "MESSAGE_TOO_LARGE",
                        "MALFORMED_MESSAGE",
                        "EMAIL_NOT_FOUND",
                    ):
                        raise
                    skipped += 1
                    complete = False
        messages.sort(key=lambda message: (message["date"] or "", message["uid"]), reverse=True)
        offset, limit = params.get("offset", 0), params.get("limit", 20)
        if len(folders) == 1 and not local and not headers:
            return {
                "messages": messages,
                "complete": complete,
                "next_offset": page_next,
                "scanned": scanned,
                "skipped": skipped,
            }
        next_offset = offset + limit if offset + limit < len(messages) else None
        return {
            "messages": messages[offset : offset + limit],
            "complete": complete,
            "next_offset": next_offset,
            "scanned": scanned,
            "skipped": skipped,
        }

    def special(self, kind):
        override = self.config.get("folders", {}).get(kind)
        folders = self.folders(False)
        if override:
            if not any(folder["name"] == override for folder in folders):
                raise MailError("FOLDER_NOT_FOUND", "Configured special-use folder does not exist.")
            return override
        flag = {"sent": "\\Sent", "drafts": "\\Drafts", "trash": "\\Trash"}[kind]
        matches = [
            folder["name"]
            for folder in folders
            if flag.lower() in [item.lower() for item in folder["flags"]]
        ]
        if not matches:
            aliases = {
                "sent": ["sent", "sent messages", "sent items"],
                "drafts": ["drafts"],
                "trash": ["trash", "deleted messages", "deleted items"],
            }[kind]
            matches = [folder["name"] for folder in folders if folder["name"].lower() in aliases]
        if len(matches) != 1:
            raise MailError(
                "SPECIAL_FOLDER_UNAVAILABLE", f"Configure IMAP_{kind.upper()}_FOLDER explicitly."
            )
        return matches[0]

    def append(self, params):
        folder = self.special(params["kind"])
        raw = base64.b64decode(params["raw"], validate=True)
        if len(raw) > self.config["max_message_bytes"]:
            raise MailError("MESSAGE_TOO_LARGE", "MIME message exceeds the configured size limit.")
        flag = "\\Draft" if params["kind"] == "drafts" else "\\Seen"
        checked(self.client.append(quote(utf7_encode(folder)), flag, None, raw))
        data = self.client.response("APPENDUID")[1]
        parts = data[0].split() if data and data[0] else []
        return {
            "folder": folder,
            "uid_validity": parts[0].decode() if len(parts) == 2 else "",
            "uid": int(parts[1]) if len(parts) == 2 else 0,
            "identifiers_available": len(parts) == 2,
        }

    def mutate(self, operation, params):
        folder, uid = params["folder"], params["uid"]
        validity = self.select(folder, params.get("uid_validity"), False)
        # Existence check prevents treating a no-op STORE on an absent UID as success.
        raw, flags = self.fetch(uid, True)
        if params.get("expected_hash"):
            full, _ = self.fetch(uid)
            if hashlib.sha256(full).hexdigest() != params["expected_hash"]:
                raise MailError("STALE_MESSAGE", "Message changed since deletion review.")
        del raw
        if operation == "mark":
            setting = {
                "read": ("+FLAGS.SILENT", "\\Seen"),
                "unread": ("-FLAGS.SILENT", "\\Seen"),
                "flag": ("+FLAGS.SILENT", "\\Flagged"),
                "unflag": ("-FLAGS.SILENT", "\\Flagged"),
            }[params["action"]]
            checked(self.client.uid("STORE", str(uid), setting[0], f"({setting[1]})"))
            return {
                "folder": folder,
                "uid": uid,
                "uid_validity": validity,
                "action": params["action"],
            }
        # imaplib caches pre-login capabilities as strings. Dovecot advertises
        # UIDPLUS and MOVE after LOGIN, so query the authenticated session.
        caps = set()
        for line in checked(self.client.capability()):
            if line:
                caps.update(
                    (line.decode("ascii") if isinstance(line, bytes) else line).upper().split()
                )
        if operation == "retire_draft":
            if "\\Draft" not in flags:
                raise MailError(
                    "STALE_MESSAGE", "Remote message is no longer a draft; leaving it intact."
                )
            checked(self.client.uid("STORE", str(uid), "+FLAGS.SILENT", "(\\Deleted)"))
            if "UIDPLUS" in caps:
                checked(self.client.uid("EXPUNGE", str(uid)))
            return {"retired": True, "pending_expunge": "UIDPLUS" not in caps}
        if operation == "delete":
            if "UIDPLUS" not in caps:
                raise MailError(
                    "UNSUPPORTED",
                    "Permanent deletion requires UIDPLUS; global EXPUNGE is never used.",
                )
            checked(self.client.uid("STORE", str(uid), "+FLAGS.SILENT", "(\\Deleted)"))
            checked(self.client.uid("EXPUNGE", str(uid)))
            return {"deleted": True, "uid": uid, "uid_validity": validity}
        destination = self.special("trash") if operation == "trash" else params["destination"]
        if operation == "move":
            reserved = [self.special("trash")]
            reserved.extend(
                f["name"]
                for f in self.folders(False)
                if any(flag.lower() == "\\trash" for flag in f["flags"])
            )
            target = destination.casefold()
            for item in reserved:
                base = item.casefold()
                if target == base or target.startswith((base + "/", base + ".")):
                    raise MailError("APPROVAL_REQUIRED", "Use the dedicated Trash operation.")
        if operation == "trash" and params.get("destination") != destination:
            raise MailError("STALE_MESSAGE", "Trash folder changed since approval.")
        if folder == destination:
            raise MailError("INVALID_INPUT", "Source and destination folder are identical.")
        if not any(item["name"] == destination for item in self.folders(False)):
            raise MailError("FOLDER_NOT_FOUND", "Destination folder does not exist.")
        if "MOVE" in caps:
            checked(self.client.uid("MOVE", str(uid), quote(utf7_encode(destination))))
            pending = False
        else:
            checked(self.client.uid("COPY", str(uid), quote(utf7_encode(destination))))
            checked(self.client.uid("STORE", str(uid), "+FLAGS.SILENT", "(\\Deleted)"))
            pending = "UIDPLUS" not in caps
            if not pending:
                checked(self.client.uid("EXPUNGE", str(uid)))
        data = self.client.response("COPYUID")[1]
        return {
            "destination": destination,
            "pending_expunge": pending,
            "copy_uid": data[0].decode() if data and data[0] else None,
        }

    def run(self, operation, params):
        if operation == "parse":
            raw = base64.b64decode(params["raw"], validate=True)
            if len(raw) > self.config["max_message_bytes"]:
                raise MailError(
                    "MESSAGE_TOO_LARGE", "MIME message exceeds the configured size limit."
                )
            return parse_message(raw, "fixture", 1, "1")[0]
        policy = self.config.get("delete_mode", "deny")
        if (operation == "delete" and policy != "full") or (
            operation == "trash" and policy not in ("trash", "full")
        ):
            raise MailError("DELETE_FORBIDDEN", "Deletion is not enabled for this mailbox.")
        self.connect()
        if operation == "test":
            return {
                "connected": True,
                "tls": True,
                "authenticated_account": self.config["username"],
            }
        if operation == "mailboxes":
            return self.folders()
        if operation == "special":
            return {"folder": self.special(params["kind"])}
        if operation == "read":
            return self.read(params)
        if operation == "download":
            return self.read(params, True)
        if operation in ("search", "index"):
            return self.search(params, operation == "index")
        if operation == "append":
            return self.append(params)
        if operation in ("mark", "move", "trash", "delete", "retire_draft"):
            return self.mutate(operation, params)
        raise MailError("INVALID_INPUT", "Unknown private mail operation.")


def main():
    worker = None
    try:
        request = json.loads(sys.stdin.buffer.read(300 * 1024 * 1024 + 1))
        worker = Worker(request["config"])
        result = worker.run(request["operation"], request.get("params", {}))
        response = {"ok": True, "result": result}
    except MailError as error:
        response = {"ok": False, "error": {"code": error.code, "message": error.message}}
    except ssl.SSLError:
        response = {
            "ok": False,
            "error": {
                "code": "TLS_ERROR",
                "message": "IMAP TLS certificate validation or handshake failed.",
            },
        }
    except (imaplib.IMAP4.abort, TimeoutError, OSError):
        response = {
            "ok": False,
            "error": {
                "code": "IMAP_TRANSIENT",
                "message": "IMAP connection interrupted or unavailable.",
            },
        }
    except imaplib.IMAP4.error:
        response = {
            "ok": False,
            "error": {"code": "IMAP_ERROR", "message": "IMAP operation failed."},
        }
    except Exception:
        response = {
            "ok": False,
            "error": {"code": "MALFORMED_MESSAGE", "message": "Malformed mail data or response."},
        }
    finally:
        if worker and worker.client:
            # A disconnect at logout must not discard the operation result.
            # Raw exceptions may contain private server or message data.
            with suppress(Exception):
                worker.client.logout()
    print(json.dumps(response, ensure_ascii=True, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    main()
