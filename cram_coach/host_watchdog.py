"""Out-of-process WinForms heartbeat and local, metadata-only stall samples.

Only the owner's existing child handle is used. No thread suspension, dumps,
browser content, command lines, symbol network access or elevated privileges.
"""

import ctypes as c
import json
import os
import re
import threading
import time
from contextlib import contextmanager


class _ThreadEntry(c.Structure):
    # PSS_THREAD_ENTRY. FILETIMEs have DWORD alignment.
    _fields_ = [
        ("status", c.c_uint),
        ("teb", c.c_void_p),
        ("pid", c.c_uint),
        ("tid", c.c_uint),
        ("affinity", c.c_size_t),
        ("priority", c.c_int * 2),
        ("argument", c.c_void_p),
        ("syscall", c.c_ushort),
        ("times", c.c_uint * 8),
        ("start", c.c_void_p),
        ("capture", c.c_uint * 2),
        ("flags", c.c_uint),
        ("suspended", c.c_ushort),
        ("size", c.c_ushort),
        ("context", c.c_void_p),
    ]


def _context(kernel, process, tid):
    # PSS_CAPTURE_THREADS | PSS_CAPTURE_THREAD_CONTEXT. No heap or VA clone.
    snapshot, marker = c.c_void_p(), c.c_void_p()
    flags = 0x10000B if c.sizeof(c.c_void_p) == 8 else 0x10007
    status = kernel.PssCaptureSnapshot(process, 0x180, flags, c.byref(snapshot))
    if status:
        raise c.WinError(status)
    try:
        status = kernel.PssWalkMarkerCreate(None, c.byref(marker))
        if status:
            raise c.WinError(status)
        entry = _ThreadEntry()
        while True:
            status = kernel.PssWalkSnapshot(
                snapshot, 3, marker, c.byref(entry), c.sizeof(entry)
            )
            if status:
                raise c.WinError(status)
            if entry.tid == tid and entry.context and entry.size >= 256:
                return c.create_string_buffer(c.string_at(entry.context, entry.size))
    finally:
        if marker:
            kernel.PssWalkMarkerFree(marker)
        kernel.PssFreeSnapshot(c.c_void_p(-1), snapshot)


def _frames(proc, tid):
    """Walk the captured PC against the still-running child. Stop at unwind gaps."""
    kernel = c.WinDLL("kernel32", use_last_error=True)
    dbg = c.WinDLL("dbghelp", use_last_error=True)
    process = c.c_void_p(int(proc._handle))
    context = _context(kernel, process, tid)
    wide = c.sizeof(c.c_void_p) == 8
    offsets = (248, 160, 152) if wide else (184, 180, 196)
    pc, fp, sp = (c.c_size_t.from_buffer(context, off).value for off in offsets)
    # STACKFRAME64 starts with flat PC, return, frame and stack ADDRESS64s.
    frame = c.create_string_buffer(1024)
    for off, addr in ((0, pc), (32, fp), (48, sp)):
        c.c_uint64.from_buffer(frame, off).value = addr
        c.c_uint32.from_buffer(frame, off + 12).value = 3
    dbg.SymGetModuleBase64.restype = c.c_uint64
    dbg.SymSetOptions(0x4 | 0x200 | 0x80000)  # deferred, no prompts or critical errors
    if not dbg.SymInitializeW(
        process, os.path.join(os.environ["SystemRoot"], "System32"), True
    ):
        raise c.WinError(c.get_last_error())
    try:
        stack = []
        for _ in range(40):
            address = c.c_uint64(pc)
            base = dbg.SymGetModuleBase64(process, address)
            name = c.create_unicode_buffer(256)
            if base:
                kernel.K32GetModuleBaseNameW(process, c.c_void_p(base), name, len(name))
            symbol = c.create_string_buffer(1104)
            c.c_uint.from_buffer(symbol).value = 88
            c.c_uint.from_buffer(symbol, 80).value = 1024
            displacement = c.c_uint64()
            if dbg.SymFromAddr(process, address, c.byref(displacement), symbol):
                label = c.string_at(c.addressof(symbol) + 84).decode("ascii", "replace")
                point = f"{name.value}!{label}+0x{displacement.value:x}"
            else:
                point = f"{name.value or 'unresolved'}+0x{pc - base:x}"
            if not stack or stack[-1] != point:
                stack.append(point)
            if not dbg.StackWalk64(
                0x8664 if wide else 0x14C,
                process,
                None,
                frame,
                context,
                None,
                dbg.SymFunctionTableAccess64,
                dbg.SymGetModuleBase64,
                None,
            ):
                break
            pc = c.c_uint64.from_buffer(frame).value
            if not pc:
                break
        return stack
    finally:
        dbg.SymCleanup(process)


def _wait_chain(tid):
    service = c.WinDLL("advapi32", use_last_error=True)
    service.OpenThreadWaitChainSession.restype = c.c_void_p
    session = c.c_void_p(service.OpenThreadWaitChainSession(0, None))
    if not session:
        return []
    try:
        count, cycle = c.c_uint(16), c.c_int()
        # WAITCHAIN_NODE_INFO holds two enums plus the aligned 272-byte union.
        nodes = (c.c_uint * 70 * 16)()
        if not service.GetThreadWaitChain(
            session, 0, 1, tid, c.byref(count), nodes, c.byref(cycle)
        ):
            return []
        return [
            dict(kind=row[0], state=row[1], pid=row[2] if row[0] == 8 else None,
                 tid=row[3] if row[0] == 8 else None)
            for row in nodes[: count.value]
        ]
    finally:
        service.CloseThreadWaitChainSession(session)


def _sample(proc, tid):
    result = {}
    for key, fn in (
        ("wait_chain", lambda: _wait_chain(tid)),
        ("stack", lambda: _frames(proc, tid)),
    ):
        try:
            result[key] = fn()
        except (AttributeError, OSError, ValueError) as exc:
            result[key + "_error"] = (
                getattr(exc, "winerror", None) or type(exc).__name__
            )
    # A synchronous message can block on a second UI or automation thread.
    # Never follow the chain outside the child process owned by this launcher.
    for node in result.get("wait_chain", ()):
        if node.get("pid") != proc.pid or node.get("tid") in (None, tid):
            continue
        result["receiver_tid"] = node["tid"]
        try:
            result["receiver_stack"] = _frames(proc, node["tid"])
        except (AttributeError, OSError, ValueError) as exc:
            result["receiver_error"] = getattr(exc, "winerror", None) or type(exc).__name__
        break
    return result


@contextmanager
def monitor(proc, profile):
    """Use separate readers so native sampling never backs up the host pipe."""
    stop = threading.Event()
    state = {}
    path = profile / "host-events.jsonl"
    io_lock = threading.Lock()

    def write(event):
        with io_lock:
            try:
                profile.mkdir(parents=True, exist_ok=True)
                if path.exists() and path.stat().st_size > 2_000_000:
                    path.replace(path.with_suffix(".previous.jsonl"))
                with path.open("a", encoding="utf8") as target:
                    print(
                        json.dumps(
                            dict(
                                event,
                                pid=proc.pid,
                                timestamp_ns=time.time_ns(),
                                monotonic_ms=time.monotonic_ns() // 1_000_000,
                            )
                        ),
                        file=target,
                    )
            except OSError:
                pass

    def read():
        for raw in proc.stdout:
            try:
                event = json.loads(raw)
                if not re.fullmatch(
                    r"[a-z_]{1,32}", event["phase"]
                ) or not re.fullmatch(r"[a-zA-Z0-9_-]{0,96}", event["operation_id"]):
                    continue
                row = {
                    key: int(event[key])
                    for key in ("ui_tid", "duration_ms", "code", "elapsed_ms")
                }
                row.update(phase=event["phase"], operation_id=event["operation_id"])
            except (TypeError, KeyError, ValueError, UnicodeError):
                continue
            # WinForms disposes WM_TIMER immediately before host_exit.
            # Keep measuring slow teardown, with its own clock and phase.
            if row["phase"] in ("pump", "host_started", "host_exit"):
                state["beat"] = (time.monotonic(), row)
            elif "beat" in state and state["beat"][1]["phase"] != "host_exit":
                state["beat"] = (state["beat"][0], row)
            if row["phase"] != "pump":
                write(row)

    def watch():
        # A low-priority WM_TIMER can first be delayed by legitimate work.
        # Keep sparse samples across a sustained stall, including the period
        # when Windows itself would mark the top-level window unresponsive.
        thresholds = (1, 1.5, 5, 10, 20, 40, 60)
        last, taken = None, 0
        while not stop.wait(0.25):
            beat = state.get("beat")
            if not beat:
                continue
            pulse, row = beat
            if pulse != last:
                last, taken = pulse, 0
            age = time.monotonic() - pulse
            if taken < len(thresholds) and age >= thresholds[taken] and proc.poll() is None:
                sampled = time.time_ns()
                sample = _sample(proc, row["ui_tid"])
                taken += 1
                write(
                    dict(
                        row,
                        phase="shutdown_wait" if row["phase"] == "host_exit" else "ui_stall",
                        sampled_at_ns=sampled,
                        duration_ms=round(age * 1000),
                        sample=taken,
                        **sample,
                    )
                )

    workers = [threading.Thread(target=f, daemon=True) for f in (read, watch)]
    for thread in workers:
        thread.start()
    try:
        yield
    finally:
        stop.set()
        for thread in workers:
            thread.join(0.5)
