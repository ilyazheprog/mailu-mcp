import base64
import imaplib
import io
import json
import ssl
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from imap_worker import (
    MailError,
    Worker,
    main,
    parse_list,
    parse_message,
    quote,
    utf7_decode,
    utf7_encode,
)

CONFIG = {
    "delete_mode": "full",
    "host": "mail.example.test",
    "port": 993,
    "username": "test@example.test",
    "password": "NOT_REAL",
    "timeout": 3,
    "max_scan": 100,
    "max_message_bytes": 1024 * 1024,
    "max_attachment_bytes": 1024,
    "folders": {},
}
RAW = b"From: test@example.test\r\nTo: alex@example.test\r\nSubject: Hello\r\nMessage-ID: <a@example.test>\r\n\r\nBody"


class MemorySocket:
    def __init__(self, transcript):
        self.file = io.BytesIO(transcript)
        self.sent = []

    def makefile(self, mode):
        return self.file

    def sendall(self, data):
        self.sent.append(data)

    def shutdown(self, how):
        pass

    def close(self):
        pass


class Fixture:
    capabilities = (b"IMAP4rev1", b"UIDPLUS")

    def __init__(self):
        self.commands = []

    def capability(self):
        return "OK", list(self.capabilities)

    def list(self):
        return "OK", [b'(\\Sent) "/" "Sent"', b'(\\Trash) "/" "Trash"', b'() "/" "INBOX"']

    def status(self, folder, args):
        return "OK", [b'"INBOX" (MESSAGES 1 UNSEEN 1)']

    def select(self, folder, readonly=True):
        self.commands.append(("SELECT", folder, readonly))
        return "OK", [b"1"]

    def response(self, name):
        return name, [b"42"] if name == "UIDVALIDITY" else [None]

    def uid(self, operation, *args):
        self.commands.append((operation, *args))
        if operation == "SEARCH":
            return "OK", [b"1"]
        if operation == "FETCH":
            return "OK", [
                (f"1 (UID {args[0]} FLAGS () RFC822.SIZE 100 BODY[] {{100}}".encode(), RAW),
                b")",
            ]
        return "OK", [None]


class IMAPTests(unittest.TestCase):
    def test_real_imaplib_login_over_injected_socket_and_verified_context(self):
        wire = MemorySocket(
            b"* OK fixture\r\n* CAPABILITY IMAP4rev1 UIDPLUS\r\nBAAA0 OK capabilities\r\nBAAA1 OK login\r\n"
        )
        with (
            patch("imaplib.random.randint", return_value=4096),
            patch("imaplib.IMAP4._create_socket", return_value=wire),
            patch("ssl.SSLContext.wrap_socket", return_value=wire) as wrap,
        ):
            worker = Worker(CONFIG)
            worker.connect()
            self.assertTrue(any(b"LOGIN test@example.test" in command for command in wire.sent))
            self.assertEqual(worker.client.ssl_context.verify_mode, ssl.CERT_REQUIRED)
            self.assertTrue(worker.client.ssl_context.check_hostname)
            self.assertGreaterEqual(
                worker.client.ssl_context.minimum_version, ssl.TLSVersion.TLSv1_2
            )
            self.assertEqual(wrap.call_args.kwargs["server_hostname"], "mail.example.test")

    def test_auth_failure_is_safe_and_not_credentials(self):
        client = Mock()
        import imaplib

        client.login.side_effect = imaplib.IMAP4.error(b"bad password NOT_REAL")
        with patch("imaplib.IMAP4_SSL", return_value=client):
            with self.assertRaises(MailError) as caught:
                Worker(CONFIG).connect()
            self.assertEqual(caught.exception.code, "AUTH_FAILED")
            self.assertNotIn("NOT_REAL", caught.exception.message)

    def test_tls_failure_is_not_disabled(self):
        with (
            patch("imaplib.IMAP4_SSL", side_effect=ssl.SSLCertVerificationError("invalid")),
            self.assertRaises(ssl.SSLCertVerificationError),
        ):
            Worker(CONFIG).connect()

    def test_unicode_folders_and_safe_quoting(self):
        for value in ["Входящие", "Черновики & Sent", "Archive/広告"]:
            self.assertEqual(utf7_decode(utf7_encode(value)), value)
        self.assertEqual(parse_list(b'(\\Sent) "/" "Sent Messages"')["name"], "Sent Messages")
        self.assertRaises(MailError, quote, "INBOX\r\nLOGOUT")

    def test_empty_mailbox(self):
        fixture = Fixture()
        fixture.uid = lambda *args: ("OK", [b""])
        result = Worker(CONFIG, fixture).search({"folder": "INBOX"})
        self.assertEqual(result["messages"], [])
        self.assertTrue(result["complete"])

    def test_list_and_unread_filters_do_not_mark_seen(self):
        fixture = Fixture()
        result = Worker(CONFIG, fixture).search(
            {"folder": "INBOX", "unread_only": True, "since": "2026-10-01"}
        )
        self.assertTrue(result["messages"][0]["unread"])
        self.assertTrue(any("BODY.PEEK" in str(command) for command in fixture.commands))
        self.assertTrue(any("UNSEEN" in command for command in fixture.commands))

    def test_uidvalidity_change_prevents_mutation(self):
        fixture = Fixture()
        with self.assertRaises(MailError) as caught:
            Worker(CONFIG, fixture).mutate(
                "mark", {"folder": "INBOX", "uid": 1, "uid_validity": "99", "action": "read"}
            )
        self.assertEqual(caught.exception.code, "STALE_UID")
        self.assertFalse(any(command[0] == "STORE" for command in fixture.commands))

    def test_authenticated_capabilities_retire_only_the_previous_draft(self):
        fixture = Fixture()
        fixture.capabilities = ("IMAP4REV1",)
        fixture.capability = lambda: ("OK", [b"IMAP4rev1 MOVE UIDPLUS"])
        worker = Worker(CONFIG, fixture)
        params = {"folder": "Drafts", "uid": 12, "uid_validity": "42"}
        with patch.object(worker, "fetch", return_value=(RAW, ["\\Draft"])):
            result = worker.mutate("retire_draft", params)
        self.assertFalse(result["pending_expunge"])
        self.assertEqual(
            fixture.commands[-2:],
            [("STORE", "12", "+FLAGS.SILENT", "(\\Deleted)"), ("EXPUNGE", "12")],
        )
        fixture.commands.clear()
        with self.assertRaises(MailError):
            worker.mutate("retire_draft", params)
        self.assertFalse(any(c[0] in ("STORE", "EXPUNGE") for c in fixture.commands))

    def test_move_fallback_is_targeted_and_never_global_expunge(self):
        fixture = Fixture()
        result = Worker(CONFIG, fixture).mutate(
            "move", {"folder": "INBOX", "uid": 1, "uid_validity": "42", "destination": "Sent"}
        )
        self.assertFalse(result["pending_expunge"])
        self.assertTrue(any(command == ("EXPUNGE", "1") for command in fixture.commands))
        fixture = Fixture()
        fixture.capabilities = (b"IMAP4rev1",)
        result = Worker(CONFIG, fixture).mutate(
            "move", {"folder": "INBOX", "uid": 1, "uid_validity": "42", "destination": "Sent"}
        )
        self.assertTrue(result["pending_expunge"])
        self.assertFalse(any(command[0] == "EXPUNGE" for command in fixture.commands))
        self.assertRaises(
            MailError,
            Worker(CONFIG, fixture).mutate,
            "delete",
            {"folder": "INBOX", "uid": 1, "uid_validity": "42"},
        )

    def test_scan_bound_is_explicit_not_a_false_no_reply(self):
        fixture = Fixture()
        original = fixture.uid
        fixture.uid = lambda operation, *args: (
            ("OK", [b"1 2 3"]) if operation == "SEARCH" else original(operation, *args)
        )
        config = dict(CONFIG, max_scan=1)
        result = Worker(config, fixture).search({"limit": 10}, True)
        self.assertFalse(result["complete"])

    def test_malformed_mime_unknown_charset_and_html_only(self):
        raw = b'Content-Type: text/html; charset="unknown-charset"\r\n\r\n<p>Hello<img src="https://tracker.test"></p>'
        message, _ = parse_message(raw, "INBOX", 1, "42")
        self.assertIn("Hello", message["html_body"])
        self.assertEqual(message["text_body"], "")
        malformed = b'Content-Type: multipart/mixed; boundary="absent"\r\n\r\nnot a multipart'
        message, _ = parse_message(malformed, "INBOX", 1, "42")
        self.assertGreater(message["defects"], 0)

    def test_read_only_probe_and_peek_never_change_flags(self):
        client = Fixture()
        worker = Worker(CONFIG, client)
        self.assertTrue(worker.run("test", {})["tls"])
        params = {"folder": "INBOX", "uid": 1, "uid_validity": "42"}
        self.assertEqual(worker.run("read", params)["subject"], "Hello")
        self.assertEqual(client.commands[0], ("SELECT", '"INBOX"', True))
        self.assertIn("BODY.PEEK", client.commands[1][-1])
        self.assertEqual(len(client.commands), 2)
        with self.assertRaises(MailError):
            worker.run("download", {**params, "attachment_id": "9"})

    def test_special_folders_and_append_identity(self):
        client = Fixture()
        worker = Worker(CONFIG, client)
        self.assertEqual(worker.run("special", {"kind": "sent"})["folder"], "Sent")
        with self.assertRaises(MailError):
            worker.special("drafts")
        client.append = Mock(return_value=("OK", []))
        client.response = Mock(return_value=("APPENDUID", [b"42 101"]))
        result = worker.run("append", {"kind": "sent", "raw": "YWJj"})
        self.assertEqual(result["uid"], 101)
        self.assertEqual(result["uid_validity"], "42")
        client.append.assert_called_once_with('"Sent"', "\\Seen", None, b"abc")
        client.response.return_value = ("APPENDUID", [None])
        self.assertFalse(worker.append({"kind": "sent", "raw": "YWJj"})["identifiers_available"])
        with self.assertRaises(MailError):
            Worker({**CONFIG, "folders": {"sent": "Missing"}}, client).special("sent")

    def test_changed_message_cannot_be_deleted_after_review(self):
        client = Fixture()
        worker = Worker(CONFIG, client)
        params = {"uid": 1, "folder": "INBOX", "uid_validity": "42", "expected_hash": "0" * 64}
        with self.assertRaises(MailError) as failure:
            worker.run("delete", params)
        self.assertEqual(failure.exception.code, "STALE_MESSAGE")
        self.assertTrue(all(c[0] in ("SELECT", "FETCH") for c in client.commands))

    def test_private_protocol_redacts_transport_failures_and_logs_out(self):
        for exc, code in [
            (ssl.SSLError("secret"), "TLS_ERROR"),
            (TimeoutError("secret"), "IMAP_TRANSIENT"),
            (imaplib.IMAP4.error("secret"), "IMAP_ERROR"),
            (ValueError("secret"), "MALFORMED_MESSAGE"),
            (MailError("INVALID_INPUT", "invalid"), "INVALID_INPUT"),
            (None, None),
        ]:
            with (
                self.subTest(code=code),
                patch("sys.stdin") as stdin,
                patch("sys.stdout", new_callable=io.StringIO) as stdout,
                patch("imap_worker.Worker") as cls,
            ):
                stdin.buffer.read.return_value = b'{"operation":"test","config":{}}'
                worker = cls.return_value
                worker.run.side_effect = exc
                worker.run.return_value = {"connected": True}
                worker.client.logout.side_effect = OSError("secret")
                main()
                output = stdout.getvalue()
                self.assertNotIn("secret", output)
                result = json.loads(output)
                self.assertEqual(result["ok"], code is None)
                if code:
                    self.assertEqual(result["error"]["code"], code)
                worker.client.logout.assert_called_once()

    def test_offline_parse_obeys_limit(self):
        raw = {"raw": base64.b64encode(RAW).decode()}
        self.assertEqual(Worker(CONFIG).run("parse", raw)["subject"], "Hello")
        with self.assertRaises(MailError):
            Worker({**CONFIG, "max_message_bytes": 1}).run("parse", raw)

    def test_search_filters_and_skipped_messages(self):
        client = Fixture()
        worker = Worker(CONFIG, client)
        params = {
            "folder": "INBOX",
            "subject": "Hello",
            "to": "alex@example.test",
            "message_id": "<a@example.test>",
            "since": "2026-01-02",
        }
        self.assertEqual(len(worker.run("search", params)["messages"]), 1)
        search = next(c for c in client.commands if c[0] == "SEARCH")
        for criterion in ("TO", "CC", "BCC", "HEADER", "SUBJECT", "SINCE"):
            self.assertIn(criterion, search)
        self.assertFalse(worker.search({"folder": "INBOX", "subject": "Привет"})["messages"])
        with self.assertRaises(MailError):
            worker.search({"folder": "INBOX", "since": "invalid"})
        with patch.object(worker, "fetch", side_effect=MailError("EMAIL_NOT_FOUND", "gone")):
            page = worker.search(params)
            self.assertEqual(page["skipped"], 1)
            self.assertFalse(page["complete"])

    def test_uid_scoped_mutations_validate_destination(self):
        client = Fixture()
        client.capabilities = (b"UIDPLUS", b"MOVE")
        worker = Worker(CONFIG, client)
        params = {"folder": "INBOX", "uid": 1, "uid_validity": "42"}
        worker.run("mark", {**params, "action": "unread"})
        self.assertIn(("STORE", "1", "-FLAGS.SILENT", "(\\Seen)"), client.commands)
        for dest in ("INBOX", "Missing"):
            with self.assertRaises(MailError):
                worker.run("move", {**params, "destination": dest})
        with self.assertRaises(MailError):
            worker.run("trash", {**params, "destination": "Sent"})
        self.assertFalse(worker.run("move", {**params, "destination": "Sent"})["pending_expunge"])
        self.assertTrue(worker.run("delete", params)["deleted"])
        self.assertEqual(client.commands[-1], ("EXPUNGE", "1"))

    def test_deletion_policy_blocks_before_connect_and_forbids_trash_move(self):
        for mode, op in (("deny", "trash"), ("trash", "delete"), ("bad", "delete")):
            worker = Worker({**CONFIG, "delete_mode": mode})
            with self.assertRaises(MailError) as err:
                worker.run(op, {})
            self.assertEqual(err.exception.code, "DELETE_FORBIDDEN")
        client = Fixture()
        with self.assertRaises(MailError) as err:
            Worker(CONFIG, client).run(
                "move", {"uid": 1, "folder": "INBOX", "destination": "Trash"}
            )
        self.assertEqual(err.exception.code, "APPROVAL_REQUIRED")
        self.assertFalse(any(c[0] in ("COPY", "MOVE", "STORE") for c in client.commands))

    def test_russian_opt_out_detection(self):
        raw = "From: test@example.test\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nПожалуйста, не пишите нам больше.".encode()
        message, _ = parse_message(raw, "INBOX", 1, "42")
        self.assertTrue(message["opt_out_detected"])


if __name__ == "__main__":
    unittest.main()
