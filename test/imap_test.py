import io
import ssl
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from imap_worker import (
    MailError,
    Worker,
    parse_list,
    parse_message,
    quote,
    utf7_decode,
    utf7_encode,
)

CONFIG = {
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

    def test_russian_opt_out_detection(self):
        raw = "From: test@example.test\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nПожалуйста, не пишите нам больше.".encode()
        message, _ = parse_message(raw, "INBOX", 1, "42")
        self.assertTrue(message["opt_out_detected"])


if __name__ == "__main__":
    unittest.main()
