"""One-shot, reviewed algorithms only. No modules are imported after lockdown."""
import ctypes
import errno
import json
import os
import resource
import socket
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import factors


def lockdown():
    resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
    resource.setrlimit(resource.RLIMIT_AS, (128 << 20, 128 << 20))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    sec = ctypes.CDLL("libseccomp.so.2")
    sec.seccomp_init.restype = ctypes.c_void_p
    sec.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    sec.seccomp_load.argtypes = [ctypes.c_void_p]
    ctx = sec.seccomp_init(0x50000 | errno.EPERM)
    if not ctx:
        raise RuntimeError("seccomp_init")
    for name in ("read", "write", "close", "exit", "exit_group", "futex", "munmap",
                 "brk", "mmap", "mremap", "mprotect", "madvise", "rt_sigreturn",
                 "rt_sigaction", "clock_gettime", "getpid", "gettid", "sigaltstack"):
        nr = sec.seccomp_syscall_resolve_name(name.encode())
        if nr < 0 or sec.seccomp_rule_add(ctx, 0x7fff0000, nr, 0):
            raise RuntimeError("seccomp_rule")
    if sec.seccomp_load(ctx):
        raise RuntimeError("seccomp_load")


def probe():
    for operation in (lambda: os.open("/etc/hosts", os.O_RDONLY), socket.socket, lambda: os.open("/tmp", os.O_RDONLY)):
        try:
            operation()
        except PermissionError:
            continue
        raise RuntimeError("isolation missing")
    return "sealed"


def signals(closes, fast=20, slow=60):
    # Only the prefix through the current close is used.
    result, a, b = [], 0, 0
    for i, close in enumerate(closes):
        a += close - (closes[i-fast] if i >= fast else 0)
        b += close - (closes[i-slow] if i >= slow else 0)
        result.append(None if i+1 < slow else a*slow > b*fast)
    return result


UNIT = 100_000_000
STEP = 1000


def score(rows, signal, start, end, fee, stress=""):
    # Independent window, no carried position, mark inventory at the last close.
    cash = peak = last = 100*UNIT
    qty = dd = fills = 0
    prev = False
    pending = {}
    deltas = []
    for i in range(start, end):
        close, bid, ask, volume = rows[i]
        if stress == "missing" and (i-start) % 7 == 0:
            bid = ask = 0
        if stress == "partial":
            volume = min(volume, 20000)
        action = pending.pop(i, None)
        if action is not None and bid and ask and volume:
            price = ask if action else bid
            target = (cash*UNIT + qty*close)//(5*price)
            size = min(volume, max(0, target-qty) if action else qty)
            size = size//STEP*STEP
            value = size*price//UNIT
            if value >= 5*UNIT:
                qty += size if action else -size
                cash += (-value if action else value) - value*fee//10000
                fills += 1
        if signal[i] != prev:
            prev = signal[i]
            pending[i + (2 if stress == "delay" else 1)] = prev
        w = cash + qty*close//UNIT
        peak = max(peak, w)
        dd = max(dd, (peak-w)*UNIT//peak)
        deltas.append(w-last)
        last = w
    return {"net": last-100*UNIT, "maxDD": dd, "fills": fills}, deltas


def strategy(closes, spec):
    """Compose causal entry/exit rules. Only the fixed interpreter runs in the worker."""
    fast, slow = spec["fast"], spec["slow"]
    trending = signals(closes, fast, slow)
    active = False
    out = []
    for i, price in enumerate(closes):
        if i < slow:
            out.append(False)
            continue
        past = closes[i-slow:i]
        kind = spec["family"]
        if kind == "breakout":
            buy = price > max(past)
            sell = price < min(past[-fast:])
        elif kind == "reversion":
            buy = price*slow*10000 < sum(past)*(10000-spec["threshold"])
            sell = price*fast >= sum(past[-fast:])
        else:
            buy = trending[i] and price*10000 > past[-fast]*(10000+spec["threshold"])
            sell = not trending[i]
        if kind == "breakout":
            buy = buy and price*10000 > max(past)*(10000+spec["threshold"])
        volatility = (max(past)-min(past))*10000//price
        if buy:
            gates = {
                "risingMean": sum(past[-fast:]) > sum(closes[i-fast-1:i-1]),
                "aboveSlow": price*slow > sum(past),
                "positiveMomentum": price > past[-fast],
                "calm": volatility <= spec["rangeLimit"]//2,
                "pullback": price < past[-1],
            }
            buy = all(gates[key] for key in spec["gates"])
        if sell or volatility > spec["rangeLimit"]:
            active = False
        elif buy:
            active = True
        out.append(active)
    return out


def study(payload):
    rows = payload["rows"]
    closes = [row[0] for row in rows]
    base = signals(closes)
    trial = strategy(closes, payload["spec"]) if "spec" in payload else signals(closes, 10, 50)
    windows, blocks = [], []
    for start, end in payload["windows"]:
        assert 60 <= start < end <= len(rows)
        stats = {}
        for mode in ("normal", "double", "delay", "missing", "partial"):
            fee = payload["fee"] * (2 if mode == "double" else 1)
            a, da = score(rows, base, start, end, fee, mode)
            b, db = score(rows, trial, start, end, fee, mode)
            stats[mode] = {"baseline": a, "trial": b, "delta": b["net"]-a["net"]}
            if mode == "normal":
                for i in range(0, len(da), 42):
                    blocks.append(sum(db[i:i+42])-sum(da[i:i+42]))
        windows.append(stats)
    return {"windows": windows, "blocks": blocks}


def main():
    lockdown()
    data = json.loads(sys.stdin.buffer.read(4 << 20))
    if data["job"] == "portfolio":
        result = factors.run(data)
    elif data["job"] == "probe":
        result = probe()
    elif data["job"] == "signals":
        result = signals(data["closes"])
    elif data["job"] == "study":
        result = study(data)
    else:
        raise ValueError("unknown worker task")
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
