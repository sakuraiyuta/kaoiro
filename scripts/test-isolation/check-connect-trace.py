#!/usr/bin/env python3
"""Run a command under strace and check its IPv4/IPv6 connect attempts."""

import ipaddress
import re
import shutil
import subprocess
import sys
from pathlib import Path


FAMILY = re.compile(r"sa_family=(AF_INET6|AF_INET)\b")
CONNECT = re.compile(r"\bconnect\(")
RESUMED_CONNECT = re.compile(r"<\.\.\.\s+connect resumed>")
UNFINISHED_CONNECT = re.compile(r"\bconnect\(.*<unfinished \.\.\.>")
PID_PREFIX = re.compile(r"^(?:\[pid\s+)?(\d+)(?:\]\s*|\s+)")
IPV4 = re.compile(r'sin_addr=inet_addr\("([^"]+)"\)')
IPV6 = re.compile(r'inet_pton\(AF_INET6, "([^"]+)"')
CONTROL_ADDRESS = ipaddress.ip_address("192.0.2.1")


def fail(message):
    print(f"::error::{message}", file=sys.stderr)
    raise SystemExit(1)


def classify_connect(text, external, number):
    family = FAMILY.search(text)
    if not family:
        return

    address_pattern = IPV6 if family.group(1) == "AF_INET6" else IPV4
    address_match = address_pattern.search(text)
    if not address_match:
        fail(
            "Could not classify an Internet connect at "
            f"trace line {number}."
        )
    try:
        address = ipaddress.ip_address(address_match.group(1))
    except ValueError:
        fail(f"Could not parse an Internet address at trace line {number}.")
    version = 6 if family.group(1) == "AF_INET6" else 4
    if address.version != version:
        fail(f"Address family mismatch at trace line {number}.")

    mapped = address.ipv4_mapped if address.version == 6 else None
    if not address.is_loopback and not (mapped and mapped.is_loopback):
        external.add(address)


def trace_pid(line):
    prefix = PID_PREFIX.match(line)
    return prefix.group(1) if prefix else None


def scan_trace_contents(contents):
    connect_count = 0
    external = set()
    pending = {}
    for number, line in enumerate(contents.splitlines(), start=1):
        resumed = RESUMED_CONNECT.search(line)
        if resumed:
            pid = trace_pid(line)
            unfinished = pending.pop(pid, None)
            if unfinished is None:
                fail(
                    "Connect resumed without a matching unfinished call "
                    f"at trace line {number}."
                )
            classify_connect(
                f"{unfinished} {line[resumed.end():]}", external, number
            )
            continue

        if not CONNECT.search(line):
            continue
        connect_count += 1
        if UNFINISHED_CONNECT.search(line):
            pid = trace_pid(line)
            if pid in pending:
                fail(
                    "A process has more than one unfinished connect at "
                    f"trace line {number}."
                )
            pending[pid] = line
            continue

        classify_connect(line, external, number)

    if connect_count == 0:
        fail("The connect trace contains no connect syscall.")
    if pending:
        fail(
            "The connect trace has an unfinished connect "
            "without a resumed call."
        )
    return connect_count, external


def scan_trace(path):
    try:
        contents = path.read_text(encoding="utf-8")
    except OSError as error:
        fail(f"Could not read connect trace ({error.strerror}).")

    if not contents:
        fail("The connect trace is empty.")
    return scan_trace_contents(contents)


def no_nonloopback_connects(external):
    return not external


def run_parser_self_test():
    contents = (
        '410 connect(3, {sa_family=AF_INET, '
        'sin_addr=inet_addr("127.0.0.1")}, 16 <unfinished ...>\n'
        "420 connect(4, {<unfinished ...>\n"
        "410 <... connect resumed>) = 0\n"
        '420 <... connect resumed>{sa_family=AF_INET, '
        'sin_addr=inet_addr("192.0.2.1")}, 16) = -1 ENETUNREACH\n'
    )
    connect_count, external = scan_trace_contents(contents)
    if connect_count != 2 or external != {CONTROL_ADDRESS}:
        fail(
            "The split-connect parser self-test did not detect "
            "the control address."
        )
    if no_nonloopback_connects(external):
        fail("The suite policy accepted the split-connect control address.")
    print(
        "Connect trace parser self-test passed: "
        "split address detected by PID."
    )


def main():
    if sys.argv[1:] == ["self-test"]:
        run_parser_self_test()
        return

    if len(sys.argv) < 5 or sys.argv[3] != "--":
        fail("Usage: check-connect-trace.py suite|control TRACE -- COMMAND...")
    mode, trace_name = sys.argv[1:3]
    if mode not in {"suite", "control"}:
        fail(f"Unknown trace mode: {mode}")
    if shutil.which("strace") is None:
        fail("strace is unavailable.")

    result = subprocess.run(
        [
            "strace",
            "-f",
            "--seccomp-bpf",
            "-qq",
            "-e",
            "trace=connect",
            "-o",
            trace_name,
            "--",
            *sys.argv[4:],
        ],
        check=False,
    )
    if result.returncode != 0:
        fail("strace or the traced command exited unsuccessfully.")

    connect_count, external = scan_trace(Path(trace_name))
    if mode == "suite":
        if not no_nonloopback_connects(external):
            fail(
                "A non-loopback connect attempt occurred in the "
                "wrapper test suite."
            )
        print(
            "Connect trace passed: "
            f"{connect_count} connect syscalls; no non-loopback attempts."
        )
        return

    if no_nonloopback_connects(external):
        fail("The suite policy accepted the negative-control connect.")
    if external != {CONTROL_ADDRESS}:
        fail(
            "The negative control did not detect only the reserved "
            "test address."
        )
    print(
        "Connect trace negative control passed: "
        "reserved test address detected."
    )


if __name__ == "__main__":
    main()
