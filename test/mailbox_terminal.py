"""Drive local operator prompts in an isolated pseudo-terminal with synthetic profiles."""

import json
import os
import pty
import select
import subprocess
import sys
import tempfile
from pathlib import Path

program = Path("dist/src/main.js").resolve()


def terminal(command, answers):
    master, slave = pty.openpty()
    transcript = b""
    try:
        with subprocess.Popen(  # noqa: S603 - Node path from the test runner, no shell
            [sys.argv[1], program, "mailbox", command, "sample"],
            stdin=slave,
            stdout=slave,
            stderr=slave,
        ) as process:
            try:
                for prompt, answer in answers:
                    received = b""
                    while prompt.encode() not in received or b": " not in received:
                        if not select.select([master], [], [], 4)[0]:
                            raise AssertionError(f"Missing prompt {prompt}")
                        received += os.read(master, 4096)
                    transcript += received
                    os.write(master, (answer + "\r").encode())
                process.wait(timeout=5)
                while select.select([master], [], [], 0)[0]:
                    transcript += os.read(master, 4096)
                assert process.returncode == 0
                assert b"secret-fixture" not in transcript
            finally:
                if process.poll() is None:
                    process.kill()
    finally:
        os.close(master)
        os.close(slave)


def profiles():
    output = subprocess.check_output([sys.argv[1], program, "mailbox", "list"])  # noqa: S603
    return json.loads(output)


with tempfile.TemporaryDirectory() as work:
    os.chdir(work)
    passwords = [("SMTP password", "secret-fixture-a"), ("IMAP password", "secret-fixture-b")]
    terminal(
        "add",
        [
            ("SMTP host", "localhost"),
            ("SMTP security", "starttls"),
            ("SMTP username", "local@example.test"),
            ("SMTP port", ""),
            ("IMAP host", ""),
            ("IMAP username", ""),
            ("IMAP port", ""),
            ("From address", ""),
            ("From name", "Fixture"),
            ("Allowed aliases", ""),
            ("Trusted CA", ""),
            *passwords,
        ],
    )
    assert profiles()[0]["smtp_port"] == 587
    terminal("password", passwords)
    terminal("remove", [("Type DELETE", "DELETE MAILBOX PROFILE sample")])
    assert profiles() == []
