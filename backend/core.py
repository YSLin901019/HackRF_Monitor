"""HackRF Monitor - 核心工具：裝置資訊、sweep / IQ / FFTW 子程序執行器。"""
from __future__ import annotations

import asyncio
import json
import os
import platform
import re
import shutil
import signal
import struct
import subprocess
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
BIN = ROOT / "bin"
DATA = ROOT / "data"
WISDOM_DIR = DATA / "wisdom"
RESULTS_DIR = DATA / "results"
IQ_DIR = DATA / "iq"
CHAINS_DIR = DATA / "chains"
SWEEPS_DIR = DATA / "sweeps"
for d in (WISDOM_DIR, RESULTS_DIR, IQ_DIR, CHAINS_DIR, SWEEPS_DIR):
    d.mkdir(parents=True, exist_ok=True)

SWEEP_BIN = str(BIN / "hrfmon_sweep")
FFT_BIN = str(BIN / "hrfmon_fft")
HACKRF_INFO = shutil.which("hackrf_info") or "/usr/local/bin/hackrf_info"
HACKRF_TRANSFER = shutil.which("hackrf_transfer") or "/usr/local/bin/hackrf_transfer"

SAMPLE_RATE = 20_000_000
TUNE_STEP_MHZ = 20
FREQ_MAX_MHZ = 7250
PLAN_LEVELS = ["estimate", "measure", "patient", "exhaustive"]
ENGINES = ["fftw", "builtin", "none"]
HACKRF_USB_IDS = {("1d50", "6089"), ("1d50", "604b"), ("1d50", "cc15"), ("1fc9", "000c")}

FRAME_HDR = struct.Struct("<4sIQddd")


# ---------------------------------------------------------------- 計算工具
def fft_size_for_rbw(rbw: int) -> int:
    """與 hackrf_sweep 相同：N = 20e6 / rbw，補到 8 的奇數倍 - 4 (4, 12, 20, ...)。"""
    rbw = int(rbw)
    if rbw <= 0:
        raise ValueError("RBW 必須大於 0")
    n = SAMPLE_RATE // rbw
    if n < 4:
        raise ValueError("RBW 不可大於 5,000,000 Hz")
    if n > 8180:
        raise ValueError("RBW 不可小於 2445 Hz")
    while (n + 4) % 8:
        n += 1
    return n


def adjust_range(start: int, stop: int) -> tuple[int, int, int]:
    start, stop = int(start), int(stop)
    if start >= stop:
        raise ValueError(f"頻率範圍錯誤：{start} >= {stop}")
    if stop > FREQ_MAX_MHZ:
        raise ValueError(f"最高頻率不可超過 {FREQ_MAX_MHZ} MHz")
    steps = 1 + (stop - start - 1) // TUNE_STEP_MHZ
    return start, start + steps * TUNE_STEP_MHZ, steps


def safe_name(name: str) -> str:
    name = re.sub(r"[^\w\-.]+", "_", name.strip())[:80]
    return name.strip("._") or "unnamed"


def now_id(prefix: str) -> str:
    return f"{prefix}_{time.strftime('%Y%m%d_%H%M%S')}_{int(time.time() * 1000) % 1000:03d}"


# ---------------------------------------------------------------- 裝置資訊
def find_usb_devices() -> list[dict]:
    out = []
    base = Path("/sys/bus/usb/devices")
    if not base.exists():
        return out
    for d in base.iterdir():
        try:
            vid = (d / "idVendor").read_text().strip()
            pid = (d / "idProduct").read_text().strip()
        except OSError:
            continue
        if (vid, pid) in HACKRF_USB_IDS:
            info = {"vid": vid, "pid": pid, "sysfs": d.name}
            for k in ("busnum", "devnum", "speed", "product", "manufacturer", "serial", "version"):
                try:
                    info[k] = (d / k).read_text().strip()
                except OSError:
                    pass
            if "busnum" in info and "devnum" in info:
                info["devpath"] = f"/dev/bus/usb/{int(info['busnum']):03d}/{int(info['devnum']):03d}"
            out.append(info)
    return out


def find_device_holders(devpaths: list[str]) -> list[dict]:
    """掃描 /proc/*/fd 找出開啟 HackRF USB 節點的行程 (僅限同使用者可見的行程)。"""
    holders = []
    if not devpaths:
        return holders
    targets = set(devpaths)
    me = os.getpid()
    for p in Path("/proc").iterdir():
        if not p.name.isdigit() or int(p.name) == me:
            continue
        try:
            for fd in (p / "fd").iterdir():
                try:
                    if os.readlink(fd) in targets:
                        cmd = (p / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace").strip()
                        holders.append({"pid": int(p.name), "cmd": cmd[:400]})
                        break
                except OSError:
                    continue
        except OSError:
            continue
    return holders


def parse_hackrf_info(text: str) -> dict:
    info: dict = {"boards": []}
    board = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        m = re.match(r"hackrf_info version:\s*(.+)", line)
        if m:
            info["tools_version"] = m.group(1)
            continue
        m = re.match(r"libhackrf version:\s*(.+)", line)
        if m:
            info["lib_version"] = m.group(1)
            continue
        if line.startswith("Found HackRF"):
            board = {}
            info["boards"].append(board)
            continue
        if board is None:
            continue
        m = re.match(r"([^:]+):\s*(.*)", line)
        if m:
            key, val = m.group(1).strip(), m.group(2).strip()
            if key == "Firmware Version":
                fm = re.match(r"(.+?)\s*\(API:([\d.]+)\)", val)
                if fm:
                    board["Firmware Version"] = fm.group(1)
                    board["USB API"] = fm.group(2)
                    continue
            if key == "Part ID Number":
                board[key] = val
                continue
            if key in board:
                board[key] += "; " + val
            else:
                board[key] = val
        else:
            board.setdefault("notes", []).append(line)
    return info


def run_hackrf_info(timeout: float = 8.0) -> dict:
    t0 = time.monotonic()
    try:
        p = subprocess.run([HACKRF_INFO], capture_output=True, text=True, timeout=timeout)
        text, err, rc = p.stdout, p.stderr, p.returncode
    except FileNotFoundError:
        return {"ok": False, "error": "找不到 hackrf_info"}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "hackrf_info 逾時"}
    info = parse_hackrf_info(text)
    info["raw"] = text + (("\n" + err) if err else "")
    info["stderr"] = err.strip()
    info["busy"] = "busy" in err.lower()
    info["ok"] = rc == 0 and not info["busy"] and any("Firmware Version" in b for b in info["boards"])
    info["query_ms"] = round((time.monotonic() - t0) * 1000, 1)
    info["time"] = time.time()
    return info


def fftw_version() -> str:
    try:
        p = subprocess.run(["sh", "-c", "fftwf-wisdom -V 2>&1 | head -1"], capture_output=True, text=True, timeout=3)
        v = p.stdout.strip()
        if v:
            return v
    except Exception:
        pass
    return "?"


def system_info() -> dict:
    info = {
        "hostname": platform.node(),
        "kernel": platform.release(),
        "machine": platform.machine(),
        "python": platform.python_version(),
        "cpus": os.cpu_count(),
    }
    try:
        for line in Path("/proc/device-tree/model").read_text().split("\0"):
            if line:
                info["model"] = line
                break
    except OSError:
        pass
    try:
        for line in Path("/etc/os-release").read_text().splitlines():
            if line.startswith("PRETTY_NAME="):
                info["os"] = line.split("=", 1)[1].strip('"')
    except OSError:
        pass
    return info


class SysSampler:
    """系統 CPU / 溫度 / 記憶體取樣。"""

    def __init__(self):
        self.prev = self._read_cpu()

    @staticmethod
    def _read_cpu():
        vals = [int(x) for x in Path("/proc/stat").read_text().splitlines()[0].split()[1:]]
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        return sum(vals), idle

    def sample(self) -> dict:
        total, idle = self._read_cpu()
        pt, pi = self.prev
        self.prev = (total, idle)
        dt = total - pt
        cpu = 100.0 * (1 - (idle - pi) / dt) if dt > 0 else 0.0
        out = {"cpu": round(cpu, 1), "load": os.getloadavg()[0]}
        try:
            out["temp"] = int(Path("/sys/class/thermal/thermal_zone0/temp").read_text()) / 1000.0
        except OSError:
            pass
        try:
            mem = {}
            for line in Path("/proc/meminfo").read_text().splitlines()[:5]:
                k, v = line.split(":")
                mem[k] = int(v.split()[0])
            out["mem"] = round(100.0 * (1 - mem["MemAvailable"] / mem["MemTotal"]), 1)
        except Exception:
            pass
        return out


# ---------------------------------------------------------------- Sweep 執行
def normalize_sweep_cfg(cfg: dict) -> dict:
    c = dict(cfg)
    ranges = c.get("ranges")
    if not ranges:
        ranges = [[c.get("start", 2400), c.get("stop", 2500)]]
    norm = []
    for r in ranges:
        s, e, _ = adjust_range(r[0], r[1])
        norm.append([s, e])
    c["ranges"] = norm
    c["rbw"] = int(c.get("rbw", 100000))
    c["fft_size"] = fft_size_for_rbw(c["rbw"])
    c["lna"] = int(c.get("lna", 16))
    c["vga"] = int(c.get("vga", 20))
    c["amp"] = bool(c.get("amp", False))
    c["antenna"] = bool(c.get("antenna", False))
    c["engine"] = c.get("engine", "fftw")
    if c["engine"] not in ENGINES:
        raise ValueError("未知的 FFT 引擎")
    c["plan"] = c.get("plan", "measure")
    if c["plan"] not in PLAN_LEVELS:
        raise ValueError("未知的 FFTW plan 等級")
    c["wisdom"] = c.get("wisdom") or ""
    c["sweeps"] = int(c.get("sweeps") or 0)
    c["duration"] = float(c.get("duration") or 0)
    c["max_points"] = int(c.get("max_points", 2048))
    c["fps"] = float(c.get("fps", 10))
    c["save"] = bool(c.get("save", False))
    c["serial"] = c.get("serial") or ""
    return c


def span_mhz(cfg: dict) -> int:
    return sum(r[1] - r[0] for r in cfg["ranges"])


def build_sweep_args(c: dict, frames: bool, save_path: str | None) -> list[str]:
    args = [SWEEP_BIN, "-l", str(c["lna"]), "-g", str(c["vga"]), "-w", str(c["rbw"]),
            "-E", c["engine"], "-P", c["plan"], "-S", "500"]
    for s, e in c["ranges"]:
        args += ["-f", f"{s}:{e}"]
    if c["amp"]:
        args += ["-a", "1"]
    if c["antenna"]:
        args += ["-p", "1"]
    if c["serial"]:
        args += ["-d", c["serial"]]
    if c["sweeps"] > 0:
        args += ["-N", str(c["sweeps"])]
    if c["duration"] > 0:
        args += ["-t", str(c["duration"])]
    if c["engine"] == "fftw" and c["wisdom"]:
        wp = WISDOM_DIR / safe_name(c["wisdom"])
        if not wp.exists():
            raise ValueError(f"找不到 wisdom 檔：{c['wisdom']}")
        args += ["-W", str(wp)]
    if frames and c["engine"] != "none":
        args += ["-M", str(c["max_points"]), "-R", str(c["fps"])]
    else:
        args += ["-M", "0"]
    if save_path and c["engine"] != "none":
        args += ["-r", save_path]
    return args


async def run_sweep(cfg: dict, *, frames: bool = True, on_event=None, on_frame=None,
                    cancel: asyncio.Event | None = None) -> dict:
    """執行 hrfmon_sweep，回傳摘要。on_event(dict) / on_frame(bytes) 為 async callback。"""
    c = normalize_sweep_cfg(cfg)
    save_path = None
    if c["save"]:
        save_path = str(SWEEPS_DIR / f"sweep_{time.strftime('%Y%m%d_%H%M%S')}_{c['ranges'][0][0]}_{c['ranges'][-1][1]}_{c['rbw']}.bin")
    args = build_sweep_args(c, frames, save_path)
    summary: dict = {"config": c, "args": args, "init": None, "open": None, "streaming": None,
                     "done": None, "errors": [], "log": [], "save_path": save_path}
    t0 = time.monotonic()
    summary["start_time"] = time.time()
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=1 << 22)
    summary["pid"] = proc.pid

    async def read_err():
        while True:
            line = await proc.stderr.readline()
            if not line:
                break
            s = line.decode(errors="replace").strip()
            if not s:
                continue
            try:
                ev = json.loads(s)
            except json.JSONDecodeError:
                summary["log"].append(s)
                continue
            t = ev.get("type")
            if t in ("init", "open", "streaming", "done"):
                summary[t] = ev
            elif t == "error":
                summary["errors"].append(ev.get("msg", ""))
            elif t == "exit":
                summary["exit_ev"] = ev
            if on_event:
                await on_event(ev)

    async def read_out():
        while True:
            try:
                hdr = await proc.stdout.readexactly(FRAME_HDR.size)
            except asyncio.IncompleteReadError:
                break
            magic, n, idx, ts, f0, f1 = FRAME_HDR.unpack(hdr)
            if magic != b"HRFM":
                summary["errors"].append("frame 同步錯誤")
                break
            try:
                body = await proc.stdout.readexactly(n * 4)
            except asyncio.IncompleteReadError:
                break
            if on_frame:
                await on_frame(hdr + body)

    async def watch_cancel():
        if cancel is None:
            return
        await cancel.wait()
        if proc.returncode is None:
            try:
                proc.send_signal(signal.SIGTERM)
            except ProcessLookupError:
                pass

    watcher = asyncio.create_task(watch_cancel())
    try:
        await asyncio.gather(read_err(), read_out())
        try:
            await asyncio.wait_for(proc.wait(), timeout=10)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
    except asyncio.CancelledError:
        if proc.returncode is None:
            proc.send_signal(signal.SIGTERM)
            try:
                await asyncio.wait_for(proc.wait(), timeout=5)
            except asyncio.TimeoutError:
                proc.kill()
        raise
    finally:
        watcher.cancel()
    summary["returncode"] = proc.returncode
    summary["wall_s"] = time.monotonic() - t0
    summary["end_time"] = time.time()
    summary["metrics"] = sweep_metrics(summary)
    return summary


def sweep_metrics(s: dict) -> dict:
    """由執行摘要整理出效能指標。"""
    c = s["config"]
    init, st, done = s.get("init") or {}, s.get("streaming") or {}, s.get("done") or {}
    m: dict = {
        "ok": bool(done) and s.get("returncode") == 0 and not s["errors"],
        "error": "; ".join(s["errors"]) if s["errors"] else "",
        "rbw": c["rbw"], "fft_size": init.get("fft_size", c["fft_size"]),
        "bin_width": init.get("bin_width"), "engine": c["engine"],
        "fft_impl": init.get("fft_impl"), "plan": c["plan"] if c["engine"] == "fftw" else "-",
        "wisdom": c["wisdom"] if c["engine"] == "fftw" else "",
        "wisdom_hit": init.get("wisdom_hit"), "plan_ms": init.get("plan_ms"),
        "open_ms": (s.get("open") or {}).get("open_ms"), "setup_ms": st.get("setup_ms"),
        "span_mhz": span_mhz(c), "ranges": c["ranges"], "total_bins": init.get("total_bins"),
        "wall_s": round(s.get("wall_s", 0), 4),
    }
    if done:
        el = done.get("elapsed", 0) or 0
        sweeps = done.get("sweeps", 0)
        rate = done.get("rate", 0)
        cpu_used = (done.get("cpu_user_s", 0) + done.get("cpu_sys_s", 0)) - \
                   (st.get("cpu_user_s", 0) + st.get("cpu_sys_s", 0))
        m.update({
            "sweeps": sweeps, "elapsed_s": el, "rate": rate,
            "sweep_ms": 1000.0 / rate if rate > 0 else None,
            "sweep_ms_min": done.get("sweep_ms_min"), "sweep_ms_max": done.get("sweep_ms_max"),
            "scan_mhz_s": rate * m["span_mhz"],
            "bins_per_s": rate * (init.get("total_bins") or 0),
            "usb_MBps": done.get("usb_avg_MBps"), "blocks": done.get("blocks"),
            "fft_count": done.get("fft_count"), "fft_avg_us": done.get("fft_avg_us"),
            "fft_load_pct": 100.0 * done.get("fft_total_s", 0) / el if el > 0 else None,
            "cb_load_pct": 100.0 * done.get("cb_total_s", 0) / el if el > 0 else None,
            "cpu_pct": 100.0 * cpu_used / el if el > 0 else None,
            "reason": done.get("reason"),
        })
    return m


# ---------------------------------------------------------------- IQ 擷取
async def run_iq(cfg: dict, *, on_event=None, cancel: asyncio.Event | None = None) -> dict:
    freq = int(float(cfg.get("freq_mhz", 2440)) * 1e6)
    sr = int(float(cfg.get("sample_rate_msps", 10)) * 1e6)
    if not (2_000_000 <= sr <= 20_000_000):
        raise ValueError("取樣率需介於 2 ~ 20 Msps")
    dur = float(cfg.get("duration", 1.0))
    nsamp = int(cfg.get("num_samples") or int(sr * dur))
    if nsamp <= 0 or nsamp > 400_000_000:
        raise ValueError("樣本數超出範圍")
    bw = cfg.get("bb_bw_mhz")
    cap_id = now_id("iq")
    path = IQ_DIR / f"{cap_id}.iq"
    args = [HACKRF_TRANSFER, "-r", str(path), "-f", str(freq), "-s", str(sr), "-n", str(nsamp),
            "-l", str(int(cfg.get("lna", 16))), "-g", str(int(cfg.get("vga", 20))), "-B"]
    if bw:
        args += ["-b", str(int(float(bw) * 1e6))]
    if cfg.get("amp"):
        args += ["-a", "1"]
    if cfg.get("antenna"):
        args += ["-p", "1"]
    if cfg.get("serial"):
        args += ["-d", cfg["serial"]]
    t0 = time.monotonic()
    proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.STDOUT)
    rates, log, overruns = [], [], 0
    rx = re.compile(r"([\d.]+) MB / ([\d.]+) sec = ([\d.]+) MB/second, average power ([-\d.]+|-?inf) dBfs"
                    r"(?:, (\d+) bytes free in buffer, (\d+) overruns, longest (\d+) bytes)?")

    async def watch_cancel():
        if cancel is None:
            return
        await cancel.wait()
        if proc.returncode is None:
            proc.send_signal(signal.SIGINT)

    watcher = asyncio.create_task(watch_cancel())
    t_first = None
    try:
        while True:
            line = await proc.stdout.readline()
            if not line:
                break
            s = line.decode(errors="replace").strip()
            if not s:
                continue
            log.append(s)
            m = rx.search(s)
            if m:
                if t_first is None:
                    t_first = time.monotonic()
                r = {"MB": float(m.group(1)), "sec": float(m.group(2)), "MBps": float(m.group(3)),
                     "power_dbfs": float(m.group(4)) if "inf" not in m.group(4) else None}
                if m.group(6) is not None:
                    r["overruns"] = int(m.group(6))
                    overruns = max(overruns, int(m.group(6)))
                rates.append(r)
                if on_event:
                    await on_event({"type": "iq_progress", **r})
        await proc.wait()
    finally:
        watcher.cancel()
    wall = time.monotonic() - t0
    size = path.stat().st_size if path.exists() else 0
    tt = None
    for s in log:
        mm = re.match(r"Total time: ([\d.]+) s", s)
        if mm:
            tt = float(mm.group(1))
    meta = {
        "id": cap_id, "file": path.name, "bytes": size, "samples": size // 2,
        "requested_samples": nsamp, "freq_hz": freq, "sample_rate": sr,
        "config": cfg, "args": args, "returncode": proc.returncode,
        "wall_s": wall, "transfer_s": tt, "rates": rates, "overruns": overruns,
        "avg_MBps": (size / tt / 1e6) if tt else None, "expected_MBps": 2 * sr / 1e6,
        "log": log[-40:], "time": time.time(),
        "ok": proc.returncode == 0 and size > 0,
    }
    if size > 0:
        meta["analysis"] = analyze_iq(path, sr, freq)
    (IQ_DIR / f"{cap_id}.json").write_text(json.dumps(meta))
    return meta


def analyze_iq(path: Path, sr: int, freq: int, nfft: int = 2048) -> dict:
    raw = np.fromfile(path, dtype=np.int8, count=2 * 20_000_000)
    if raw.size < 4:
        return {}
    iq = (raw[0::2].astype(np.float32) + 1j * raw[1::2].astype(np.float32)) / 128.0
    n = iq.size
    nseg = max(1, min(400, n // nfft))
    win = np.hanning(nfft).astype(np.float32)
    psd = np.zeros(nfft, dtype=np.float64)
    step = max(nfft, (n - nfft) // max(1, nseg - 1)) if nseg > 1 else nfft
    used = 0
    for k in range(nseg):
        seg = iq[k * step:k * step + nfft]
        if seg.size < nfft:
            break
        psd += np.abs(np.fft.fft(seg * win)) ** 2
        used += 1
    psd /= max(used, 1) * (np.sum(win) ** 2)
    psd_db = 10 * np.log10(np.fft.fftshift(psd) + 1e-20)
    freqs = (np.fft.fftshift(np.fft.fftfreq(nfft, 1 / sr)) + freq) / 1e6
    tn = min(n, 2000)
    cn = min(n, 4000)
    cidx = np.linspace(0, n - 1, cn).astype(int)
    pwr = float(np.mean(np.abs(iq) ** 2))
    i_m, q_m = float(np.mean(iq.real)), float(np.mean(iq.imag))
    i_s, q_s = float(np.std(iq.real)), float(np.std(iq.imag))
    peak_i = int(np.argmax(psd_db))
    clip = float(np.mean((np.abs(raw) >= 127))) * 100
    return {
        "psd_freq_mhz": np.round(freqs, 6).tolist(), "psd_db": np.round(psd_db, 2).tolist(),
        "segments": used, "time_i": np.round(iq.real[:tn], 4).tolist(), "time_q": np.round(iq.imag[:tn], 4).tolist(),
        "const_i": np.round(iq.real[cidx], 4).tolist(), "const_q": np.round(iq.imag[cidx], 4).tolist(),
        "power_dbfs": 10 * np.log10(pwr + 1e-20), "dc_i": i_m, "dc_q": q_m,
        "iq_gain_imbalance_db": 20 * np.log10((i_s + 1e-12) / (q_s + 1e-12)),
        "peak_freq_mhz": float(freqs[peak_i]), "peak_db": float(psd_db[peak_i]),
        "clip_pct": clip, "analyzed_samples": int(n),
    }


# ---------------------------------------------------------------- FFTW wisdom / bench
async def run_fft_tool(args: list[str], on_event=None, cancel: asyncio.Event | None = None) -> list[dict]:
    proc = await asyncio.create_subprocess_exec(FFT_BIN, *args, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.PIPE)
    events = []

    async def watch_cancel():
        if cancel is None:
            return
        await cancel.wait()
        if proc.returncode is None:
            proc.kill()

    watcher = asyncio.create_task(watch_cancel())
    try:
        while True:
            line = await proc.stdout.readline()
            if not line:
                break
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            events.append(ev)
            if on_event:
                await on_event(ev)
        err = (await proc.stderr.read()).decode(errors="replace")
        await proc.wait()
    finally:
        watcher.cancel()
    if proc.returncode != 0:
        msg = err.strip() or f"hrfmon_fft exit {proc.returncode}"
        if cancel is not None and cancel.is_set():
            msg = "已取消"
        raise RuntimeError(msg)
    return events


def wisdom_summary(path: Path) -> dict:
    """解析 wisdom 檔內容，列出含有的 FFT 問題數量。"""
    try:
        text = path.read_text(errors="replace")
    except OSError:
        return {}
    entries = re.findall(r"\(fftwf?_\w+", text)
    return {"entries": len(entries), "bytes": len(text.encode()),
            "header": text.splitlines()[0][:120] if text else ""}
