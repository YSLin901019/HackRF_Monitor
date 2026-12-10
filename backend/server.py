"""HackRF Monitor - aiohttp 伺服器：REST API + WebSocket + 任務管理。

啟動：  .venv/bin/python backend/server.py --port 8088
"""
from __future__ import annotations

import argparse
import asyncio
import csv
import io
import json
import logging
import statistics
import time
import traceback
from pathlib import Path

from aiohttp import WSMsgType, web

import core
from core import (CHAINS_DIR, IQ_DIR, RESULTS_DIR, SWEEPS_DIR, WISDOM_DIR, fft_size_for_rbw,
                  normalize_sweep_cfg, now_id, run_fft_tool, run_iq, run_sweep, safe_name)

log = logging.getLogger("hrfmon")
WEB_DIR = core.ROOT / "web"


# ====================================================================== WebSocket hub
class Hub:
    def __init__(self):
        self.clients: set[web.WebSocketResponse] = set()

    async def send(self, msg: dict):
        if not self.clients:
            return
        data = json.dumps(msg, default=str)
        await asyncio.gather(*(self._safe(ws.send_str, data) for ws in list(self.clients)))

    async def send_bytes(self, data: bytes):
        if not self.clients:
            return
        await asyncio.gather(*(self._safe(ws.send_bytes, data) for ws in list(self.clients)))

    async def _safe(self, fn, data):
        try:
            await asyncio.wait_for(fn(data), timeout=2)
        except Exception:
            pass


hub = Hub()


# ====================================================================== 任務管理
class Job:
    def __init__(self, kind: str, title: str, slot: str):
        self.id = now_id(kind)
        self.kind = kind
        self.title = title
        self.slot = slot
        self.status = "running"
        self.started = time.time()
        self.ended = None
        self.progress = {"done": 0, "total": 0, "text": ""}
        self.result_id = None
        self.error = ""
        self.cancel = asyncio.Event()
        self.task: asyncio.Task | None = None

    def to_dict(self):
        return {"id": self.id, "kind": self.kind, "title": self.title, "slot": self.slot,
                "status": self.status, "started": self.started, "ended": self.ended,
                "progress": self.progress, "result_id": self.result_id, "error": self.error}

    async def set_progress(self, done=None, total=None, text=None):
        if done is not None:
            self.progress["done"] = done
        if total is not None:
            self.progress["total"] = total
        if text is not None:
            self.progress["text"] = text
        await hub.send({"type": "job", "job": self.to_dict()})


class Jobs:
    """device 槽：同時只能有一個使用 HackRF 的任務；cpu 槽：wisdom 建立 / FFT 基準。"""

    def __init__(self):
        self.slots: dict[str, Job | None] = {"device": None, "cpu": None}
        self.history: list[dict] = []
        self.last_stats: dict | None = None
        self.last_init: dict | None = None

    def busy(self, slot: str) -> bool:
        j = self.slots.get(slot)
        return j is not None and j.status == "running"

    async def start(self, slot: str, kind: str, title: str, fn) -> Job:
        if self.busy(slot):
            cur = self.slots[slot]
            raise web.HTTPConflict(text=json.dumps({"error": f"已有任務執行中：{cur.title}"}),
                                   content_type="application/json")
        job = Job(kind, title, slot)
        self.slots[slot] = job

        async def runner():
            try:
                res = await fn(job)
                job.status = "cancelled" if job.cancel.is_set() else "done"
                if isinstance(res, str):
                    job.result_id = res
            except asyncio.CancelledError:
                job.status = "cancelled"
            except Exception as e:  # noqa: BLE001
                job.status = "error"
                job.error = str(e)
                log.error("job %s failed: %s", job.id, traceback.format_exc())
            finally:
                job.ended = time.time()
                self.history.insert(0, job.to_dict())
                del self.history[50:]
                await hub.send({"type": "job", "job": job.to_dict()})

        job.task = asyncio.create_task(runner())
        await hub.send({"type": "job", "job": job.to_dict()})
        return job

    async def stop(self, slot: str):
        j = self.slots.get(slot)
        if j and j.status == "running":
            j.cancel.set()
            return True
        return False


jobs = Jobs()


def save_result(kind: str, title: str, config: dict, payload: dict) -> str:
    rid = now_id(kind)
    data = {"id": rid, "kind": kind, "title": title, "created": time.time(), "config": config, **payload}
    (RESULTS_DIR / f"{rid}.json").write_text(json.dumps(data, default=str))
    return rid


def jresp(data, status=200):
    return web.json_response(data, status=status, dumps=lambda o: json.dumps(o, default=str))


def jerr(msg: str, status=400):
    return jresp({"error": msg}, status)


# ====================================================================== sweep 共用
async def sweep_with_broadcast(job: Job, cfg: dict, frames: bool, tag: str, extra: dict | None = None) -> dict:
    extra = extra or {}

    async def on_event(ev):
        t = ev.get("type")
        if t == "stats" or t == "done":
            jobs.last_stats = {**ev, "job": job.id, "tag": tag, **extra}
            await hub.send({"type": "sweep_stats", "job": job.id, "tag": tag, "stats": ev, **extra})
        elif t == "init":
            jobs.last_init = ev
            await hub.send({"type": "sweep_init", "job": job.id, "tag": tag, "init": ev, **extra})
        elif t in ("open", "streaming", "error"):
            await hub.send({"type": "sweep_" + t, "job": job.id, "tag": tag, "ev": ev, **extra})

    async def on_frame(b):
        await hub.send_bytes(b)

    return await run_sweep(cfg, frames=frames, on_event=on_event, on_frame=on_frame if frames else None,
                           cancel=job.cancel)


# ====================================================================== 資訊 / 狀態
INFO_CACHE: dict = {}
OUR_PIDS: set[int] = set()


async def get_info(refresh: bool) -> dict:
    loop = asyncio.get_running_loop()
    usb = core.find_usb_devices()
    holders = core.find_device_holders([u["devpath"] for u in usb if "devpath" in u])
    if refresh or "hackrf" not in INFO_CACHE:
        if jobs.busy("device"):
            INFO_CACHE.setdefault("hackrf", {"ok": False, "error": "監控系統任務執行中，暫不查詢"})
            INFO_CACHE["hackrf_note"] = "裝置使用中，顯示上次查詢結果"
        else:
            info = await loop.run_in_executor(None, core.run_hackrf_info)
            if info.get("ok") or "hackrf" not in INFO_CACHE or not INFO_CACHE["hackrf"].get("ok"):
                INFO_CACHE["hackrf"] = info
                INFO_CACHE["hackrf_note"] = ""
            else:
                # 裝置被佔用時保留上次成功的完整資訊，但更新狀態
                INFO_CACHE["hackrf_last_error"] = info
                INFO_CACHE["hackrf_note"] = "最新查詢失敗 (" + (info.get("stderr") or "")[:120] + ")，顯示上次成功結果"
    if "system" not in INFO_CACHE:
        INFO_CACHE["system"] = core.system_info()
        INFO_CACHE["fftw_version"] = await loop.run_in_executor(None, core.fftw_version)
        INFO_CACHE["tools"] = {
            "hrfmon_sweep": Path(core.SWEEP_BIN).exists(), "hrfmon_fft": Path(core.FFT_BIN).exists(),
            "hackrf_info": core.HACKRF_INFO, "hackrf_transfer": core.HACKRF_TRANSFER}
    return {**INFO_CACHE, "usb": usb, "holders": mark_holders(holders), "time": time.time()}


def mark_holders(holders):
    for h in holders:
        h["ours"] = "hrfmon_sweep" in h["cmd"] or h["pid"] in OUR_PIDS
    return holders


def status_dict():
    return {"jobs": {k: (v.to_dict() if v else None) for k, v in jobs.slots.items()},
            "last_stats": jobs.last_stats, "last_init": jobs.last_init, "history": jobs.history[:20]}


# ====================================================================== handlers
routes = web.RouteTableDef()


@routes.get("/")
async def index(request):
    return web.FileResponse(WEB_DIR / "index.html")


@routes.get("/api/info")
async def api_info(request):
    return jresp(await get_info(request.query.get("refresh") == "1"))


@routes.get("/api/status")
async def api_status(request):
    return jresp(status_dict())


@routes.post("/api/jobs/stop")
async def api_stop(request):
    body = await request.json() if request.can_read_body else {}
    slot = body.get("slot", "device")
    return jresp({"stopped": await jobs.stop(slot)})


@routes.get("/api/calc")
async def api_calc(request):
    """RBW → FFT 大小 / 實際 bin 寬度；範圍對齊。"""
    out = {}
    try:
        if "rbw" in request.query:
            rbws = [int(x) for x in request.query["rbw"].split(",") if x.strip()]
            out["rbw"] = [{"rbw": r, "fft_size": fft_size_for_rbw(r),
                           "bin_width": core.SAMPLE_RATE / fft_size_for_rbw(r)} for r in rbws]
        if "start" in request.query and "stop" in request.query:
            s, e, steps = core.adjust_range(int(request.query["start"]), int(request.query["stop"]))
            out["range"] = {"start": s, "stop": e, "steps": steps}
    except ValueError as e:
        return jerr(str(e))
    return jresp(out)


# ---------------------------------------------------------------- 即時 sweep
@routes.post("/api/sweep/start")
async def api_sweep_start(request):
    cfg = await request.json()
    try:
        c = normalize_sweep_cfg(cfg)
    except ValueError as e:
        return jerr(str(e))

    async def fn(job: Job):
        await job.set_progress(text=f"{c['ranges'][0][0]}-{c['ranges'][-1][1]} MHz, RBW {c['rbw']} Hz, {c['engine']}")
        s = await sweep_with_broadcast(job, c, frames=True, tag="live")
        m = s["metrics"]
        if not m["ok"] and not job.cancel.is_set() and m.get("error"):
            job.error = m["error"]
        await hub.send({"type": "sweep_summary", "job": job.id, "metrics": m, "save_path": s.get("save_path")})
        if c.get("record_result", True) and s.get("done"):
            return save_result("sweep", f"Sweep {c['ranges'][0][0]}-{c['ranges'][-1][1]} MHz", c,
                               {"metrics": m, "log": s["log"][-30:], "save_path": s.get("save_path")})

    job = await jobs.start("device", "live_sweep", "即時 Sweep", fn)
    return jresp({"job": job.to_dict()})


# ---------------------------------------------------------------- IQ
@routes.post("/api/iq/capture")
async def api_iq_capture(request):
    cfg = await request.json()

    async def fn(job: Job):
        await job.set_progress(text=f"{cfg.get('freq_mhz')} MHz @ {cfg.get('sample_rate_msps')} Msps")

        async def on_ev(ev):
            await hub.send({**ev, "job": job.id})

        meta = await run_iq(cfg, on_event=on_ev, cancel=job.cancel)
        if not meta["ok"]:
            job.error = "\n".join(meta["log"][-5:])
        await hub.send({"type": "iq_done", "job": job.id, "id": meta["id"], "ok": meta["ok"]})
        return meta["id"]

    job = await jobs.start("device", "iq", "IQ 擷取", fn)
    return jresp({"job": job.to_dict()})


@routes.get("/api/iq")
async def api_iq_list(request):
    out = []
    for p in sorted(IQ_DIR.glob("*.json"), reverse=True):
        try:
            m = json.loads(p.read_text())
        except Exception:
            continue
        m.pop("analysis", None)
        m.pop("log", None)
        out.append(m)
    return jresp(out)


@routes.get("/api/iq/{id}")
async def api_iq_get(request):
    p = IQ_DIR / f"{safe_name(request.match_info['id'])}.json"
    if not p.exists():
        return jerr("not found", 404)
    return web.Response(text=p.read_text(), content_type="application/json")


@routes.get("/api/iq/{id}/download")
async def api_iq_dl(request):
    p = IQ_DIR / f"{safe_name(request.match_info['id'])}.iq"
    if not p.exists():
        return jerr("not found", 404)
    return web.FileResponse(p, headers={"Content-Disposition": f'attachment; filename="{p.name}"'})


@routes.delete("/api/iq/{id}")
async def api_iq_del(request):
    i = safe_name(request.match_info["id"])
    for ext in (".iq", ".json"):
        (IQ_DIR / f"{i}{ext}").unlink(missing_ok=True)
    return jresp({"ok": True})


# ---------------------------------------------------------------- sweep 檔案
@routes.get("/api/sweepfiles")
async def api_sweepfiles(request):
    out = [{"name": p.name, "bytes": p.stat().st_size, "mtime": p.stat().st_mtime}
           for p in sorted(SWEEPS_DIR.glob("*.bin"), reverse=True)]
    return jresp(out)


@routes.get("/api/sweepfiles/{name}")
async def api_sweepfile_dl(request):
    p = SWEEPS_DIR / safe_name(request.match_info["name"])
    if not p.exists():
        return jerr("not found", 404)
    return web.FileResponse(p, headers={"Content-Disposition": f'attachment; filename="{p.name}"'})


@routes.delete("/api/sweepfiles/{name}")
async def api_sweepfile_del(request):
    (SWEEPS_DIR / safe_name(request.match_info["name"])).unlink(missing_ok=True)
    return jresp({"ok": True})


# ---------------------------------------------------------------- FFTW wisdom
def wisdom_list():
    out = []
    for p in sorted(WISDOM_DIR.glob("*.wis")):
        meta = {}
        mp = p.with_suffix(".json")
        if mp.exists():
            try:
                meta = json.loads(mp.read_text())
            except Exception:
                pass
        out.append({"name": p.name, "bytes": p.stat().st_size, "mtime": p.stat().st_mtime,
                    **core.wisdom_summary(p), "meta": meta})
    return out


@routes.get("/api/wisdom")
async def api_wisdom_list(request):
    return jresp(wisdom_list())


@routes.post("/api/wisdom/build")
async def api_wisdom_build(request):
    body = await request.json()
    level = body.get("level", "measure")
    if level not in core.PLAN_LEVELS:
        return jerr("未知的等級")
    try:
        rbws = [int(x) for x in body.get("rbws", [])]
        sizes = sorted({fft_size_for_rbw(r) for r in rbws} | {int(x) for x in body.get("sizes", [])})
    except ValueError as e:
        return jerr(str(e))
    if not sizes:
        return jerr("請至少指定一個 RBW 或 FFT 大小")
    name = safe_name(body.get("name") or f"wisdom_{level}_{time.strftime('%Y%m%d_%H%M%S')}")
    if not name.endswith(".wis"):
        name += ".wis"
    base = body.get("base")
    out = WISDOM_DIR / name
    args = ["wisdom", "-P", level, "-o", str(out)]
    if base:
        bp = WISDOM_DIR / safe_name(base)
        if not bp.exists():
            return jerr("找不到基底 wisdom")
        args += ["-i", str(bp)]
    if body.get("timelimit"):
        args += ["-T", str(float(body["timelimit"]))]
    args += [str(n) for n in sizes]

    async def fn(job: Job):
        plans = []
        started = {}
        await job.set_progress(0, len(sizes), f"{level}：{len(sizes)} 個大小")

        async def on_ev(ev):
            if ev.get("type") == "start":
                started.update(ev)
            if ev.get("type") == "plan":
                plans.append(ev)
                await job.set_progress(ev["index"], ev["total"], f"N={ev['n']} 完成 ({ev['ms']:.0f} ms)")
            await hub.send({"type": "wisdom_progress", "job": job.id, "ev": ev})

        t0 = time.time()
        await run_fft_tool(args, on_event=on_ev, cancel=job.cancel)
        meta = {"level": level, "rbws": rbws, "sizes": sizes, "plans": plans, "created": t0,
                "build_s": time.time() - t0, "base": base, "fftw_version": started.get("fftw_version")}
        out.with_suffix(".json").write_text(json.dumps(meta))
        return save_result("wisdom", f"Wisdom {name} ({level})", body, {"meta": meta, "file": name})

    job = await jobs.start("cpu", "wisdom", f"建立 Wisdom ({level})", fn)
    return jresp({"job": job.to_dict(), "name": name})


@routes.get("/api/wisdom/{name}/download")
async def api_wisdom_dl(request):
    p = WISDOM_DIR / safe_name(request.match_info["name"])
    if not p.exists():
        return jerr("not found", 404)
    return web.FileResponse(p, headers={"Content-Disposition": f'attachment; filename="{p.name}"'})


@routes.get("/api/wisdom/{name}/content")
async def api_wisdom_content(request):
    p = WISDOM_DIR / safe_name(request.match_info["name"])
    if not p.exists():
        return jerr("not found", 404)
    return web.Response(text=p.read_text(errors="replace"))


@routes.delete("/api/wisdom/{name}")
async def api_wisdom_del(request):
    p = WISDOM_DIR / safe_name(request.match_info["name"])
    p.unlink(missing_ok=True)
    p.with_suffix(".json").unlink(missing_ok=True)
    return jresp({"ok": True})


@routes.post("/api/wisdom/upload")
async def api_wisdom_upload(request):
    reader = await request.multipart()
    field = await reader.next()
    if field is None or not field.filename:
        return jerr("沒有檔案")
    name = safe_name(field.filename)
    if not name.endswith(".wis"):
        name += ".wis"
    data = await field.read(decode=False)
    if len(data) > 20 * 1024 * 1024:
        return jerr("檔案過大")
    text = data.decode(errors="replace")
    if "fftw" not in text[:200]:
        return jerr("看起來不是 FFTW wisdom 檔")
    (WISDOM_DIR / name).write_bytes(data)
    (WISDOM_DIR / name).with_suffix(".json").write_text(json.dumps({"imported": True, "created": time.time()}))
    return jresp({"ok": True, "name": name})


@routes.post("/api/fft/bench")
async def api_fft_bench(request):
    body = await request.json()
    try:
        rbws = [int(x) for x in body.get("rbws", [])]
        sizes = [fft_size_for_rbw(r) for r in rbws]
    except ValueError as e:
        return jerr(str(e))
    variants = body.get("variants") or [{"engine": "builtin"}, {"engine": "fftw", "plan": "estimate"}]
    iters = int(body.get("iters", 2000))

    async def fn(job: Job):
        rows = []
        total = len(variants) * len(sizes)
        await job.set_progress(0, total, "FFT 基準測試")
        for v in variants:
            label = v.get("label") or (v["engine"] if v["engine"] != "fftw" else
                                       f"fftw/{v.get('plan', 'measure')}" + (f"+{v['wisdom']}" if v.get("wisdom") else ""))
            args = ["bench", "-E", v["engine"], "-I", str(iters)]
            if v["engine"] == "fftw":
                args += ["-P", v.get("plan", "measure")]
                if v.get("wisdom"):
                    args += ["-W", str(WISDOM_DIR / safe_name(v["wisdom"]))]
            args += [str(n) for n in sizes]

            async def on_ev(ev, label=label):
                if ev.get("type") == "bench":
                    r = {"series": label, "rbw": rbws[ev["index"] - 1], **ev}
                    rows.append(r)
                    await job.set_progress(len(rows), total, f"{label} N={ev['n']}: {ev['avg_us']:.1f} µs")
                    await hub.send({"type": "bench_point", "job": job.id, "row": r})

            await run_fft_tool(args, on_event=on_ev, cancel=job.cancel)
            if job.cancel.is_set():
                break
        return save_result("fft_bench", body.get("title") or "FFT 運算基準", body, {"rows": rows})

    job = await jobs.start("cpu", "fft_bench", "FFT 基準測試", fn)
    return jresp({"job": job.to_dict()})


# ---------------------------------------------------------------- 效能測試 (矩陣)
def aggregate_points(points: list[dict]) -> list[dict]:
    groups: dict = {}
    for p in points:
        groups.setdefault((p["series"], p["x"]), []).append(p["m"])
    out = []
    for (series, x), ms in groups.items():
        ok = [m for m in ms if m.get("ok")]
        row = {"series": series, "x": x, "runs": len(ms), "ok_runs": len(ok)}
        for k in ("rate", "sweep_ms", "scan_mhz_s", "bins_per_s", "usb_MBps", "fft_avg_us", "fft_load_pct",
                  "cpu_pct", "plan_ms", "setup_ms", "wall_s", "sweeps", "elapsed_s", "cb_load_pct"):
            vals = [m[k] for m in ok if m.get(k) is not None]
            if vals:
                row[k] = statistics.fmean(vals)
                if len(vals) > 1:
                    row[k + "_std"] = statistics.pstdev(vals)
        for k in ("fft_size", "bin_width", "span_mhz", "wisdom_hit", "fft_impl", "engine", "plan", "total_bins"):
            if ok:
                row[k] = ok[0].get(k)
            elif ms:
                row[k] = ms[0].get(k)
        if not ok and ms:
            row["error"] = ms[0].get("error")
        out.append(row)
    return out


async def run_matrix(job: Job, spec: dict) -> dict:
    base = dict(spec.get("base", {}))
    x_param = spec.get("x_param", "rbw")
    xs = spec.get("x_values", [])
    series = spec.get("series") or [{"label": "default", "overrides": {}}]
    repeats = max(1, int(spec.get("repeats", 1)))
    live = bool(spec.get("live", False))
    pause = float(spec.get("pause", 0.3))
    points: list[dict] = []
    total = len(series) * len(xs) * repeats
    await job.set_progress(0, total, "準備中")
    t_start = time.time()
    k = 0
    for s in series:
        for x in xs:
            for r in range(repeats):
                if job.cancel.is_set():
                    break
                cfg = {**base, **s.get("overrides", {})}
                if x_param == "rbw":
                    cfg["rbw"] = int(x)
                elif x_param == "span":
                    start = int(spec.get("start_mhz", base.get("ranges", [[0, 0]])[0][0]))
                    cfg["ranges"] = [[start, start + int(x)]]
                cfg["save"] = False
                label = s.get("label", "")
                await job.set_progress(k, total, f"[{label}] {x_param}={x} 第 {r + 1}/{repeats} 次")
                try:
                    summ = await sweep_with_broadcast(job, cfg, frames=live, tag="test",
                                                      extra={"series": label, "x": x})
                    m = summ["metrics"]
                except ValueError as e:
                    m = {"ok": False, "error": str(e)}
                pt = {"series": label, "x": x, "repeat": r, "m": m, "t": time.time() - t_start}
                points.append(pt)
                k += 1
                await job.set_progress(k, total)
                await hub.send({"type": "test_point", "job": job.id, "point": pt})
                if m.get("error") and "busy" in m.get("error", "").lower() and spec.get("abort_on_busy", True):
                    job.error = "HackRF 被其他程式佔用：" + m["error"]
                    job.cancel.set()
                    break
                await asyncio.sleep(pause)
    return {"points": points, "aggregate": aggregate_points(points), "total_s": time.time() - t_start}


@routes.post("/api/tests/run")
async def api_tests_run(request):
    spec = await request.json()
    kind = spec.get("kind", "custom")
    title = spec.get("title") or {"rbw_nofftw": "RBW 測試 (無 FFTW)", "rbw_fftw": "RBW 測試 (FFTW)",
                                  "bandwidth": "頻寬測試 (固定 RBW)"}.get(kind, "自訂測試")
    if not spec.get("x_values"):
        return jerr("請設定測試點")
    stop = spec.get("base", {})
    if not stop.get("sweeps") and not stop.get("duration"):
        return jerr("請設定每點 sweep 次數或時間")
    # 先驗證每個點的設定
    try:
        for s in spec.get("series") or [{"overrides": {}}]:
            for x in spec["x_values"]:
                cfg = {**spec.get("base", {}), **s.get("overrides", {})}
                if spec.get("x_param") == "rbw":
                    cfg["rbw"] = int(x)
                else:
                    st = int(spec.get("start_mhz", 0))
                    cfg["ranges"] = [[st, st + int(x)]]
                normalize_sweep_cfg(cfg)
    except ValueError as e:
        return jerr(str(e))

    async def fn(job: Job):
        res = await run_matrix(job, spec)
        return save_result(kind, title, spec, res)

    job = await jobs.start("device", "test", title, fn)
    return jresp({"job": job.to_dict()})


# ---------------------------------------------------------------- 任務串
def validate_chain(chain: dict):
    tasks = chain.get("tasks") or []
    if not tasks:
        raise ValueError("任務串沒有任務")
    for i, t in enumerate(tasks):
        tp = t.get("type")
        if tp == "sweep":
            c = normalize_sweep_cfg(t.get("cfg", {}))
            if not c["sweeps"] and not c["duration"]:
                raise ValueError(f"第 {i + 1} 個任務 (sweep) 需設定 sweep 次數或時間")
        elif tp == "iq":
            pass
        elif tp == "delay":
            if float(t.get("cfg", {}).get("seconds", 0)) < 0:
                raise ValueError("延遲時間錯誤")
        else:
            raise ValueError(f"未知任務類型：{tp}")


async def run_chain(job: Job, chain: dict) -> dict:
    tasks = chain["tasks"]
    loops = max(1, int(chain.get("loops", 1)))
    live = bool(chain.get("live", True))
    stop_on_error = bool(chain.get("stop_on_error", False))
    plan = []
    for lp in range(loops):
        for ti, t in enumerate(tasks):
            for rep in range(max(1, int(t.get("repeat", 1)))):
                plan.append((lp, ti, rep, t))
    records = []
    t0 = time.monotonic()
    wall0 = time.time()
    await job.set_progress(0, len(plan), "開始")
    for k, (lp, ti, rep, t) in enumerate(plan):
        if job.cancel.is_set():
            break
        name = t.get("name") or f"{t['type']} #{ti + 1}"
        await job.set_progress(k, len(plan), f"迴圈 {lp + 1}/{loops} · {name} ({rep + 1})")
        await hub.send({"type": "chain_task_start", "job": job.id, "index": k, "task_index": ti, "name": name})
        rec = {"seq": k, "loop": lp, "task_index": ti, "rep": rep, "type": t["type"], "name": name,
               "t_start": time.monotonic() - t0}
        try:
            if t["type"] == "sweep":
                s = await sweep_with_broadcast(job, t.get("cfg", {}), frames=live, tag="chain",
                                               extra={"task": name})
                m = s["metrics"]
                rec.update({"ok": m.get("ok", False), "metrics": m, "active_s": m.get("elapsed_s") or 0,
                            "error": m.get("error", "")})
            elif t["type"] == "iq":
                async def on_ev(ev):
                    await hub.send({**ev, "job": job.id})
                meta = await run_iq(t.get("cfg", {}), on_event=on_ev, cancel=job.cancel)
                rec.update({"ok": meta["ok"], "active_s": meta.get("transfer_s") or 0, "iq_id": meta["id"],
                            "metrics": {k2: meta.get(k2) for k2 in ("bytes", "samples", "avg_MBps",
                                                                     "expected_MBps", "overruns", "transfer_s",
                                                                     "sample_rate", "freq_hz")},
                            "error": "" if meta["ok"] else (meta["log"][-1] if meta["log"] else "IQ 失敗")})
            elif t["type"] == "delay":
                sec = float(t.get("cfg", {}).get("seconds", 1))
                try:
                    await asyncio.wait_for(job.cancel.wait(), timeout=sec)
                except asyncio.TimeoutError:
                    pass
                rec.update({"ok": True, "active_s": 0, "metrics": {"seconds": sec}})
        except ValueError as e:
            rec.update({"ok": False, "error": str(e), "active_s": 0, "metrics": {}})
        rec["t_end"] = time.monotonic() - t0
        rec["wall_s"] = rec["t_end"] - rec["t_start"]
        records.append(rec)
        await hub.send({"type": "chain_task_done", "job": job.id, "record": rec})
        await job.set_progress(k + 1, len(plan))
        if not rec["ok"] and stop_on_error:
            job.error = f"任務失敗，停止任務串：{name} {rec.get('error', '')}"
            break
    total = time.monotonic() - t0
    return {"records": records, "summary": chain_summary(records, total, tasks), "started": wall0,
            "total_s": total}


def chain_summary(records, total, tasks):
    per_task = []
    for ti, t in enumerate(tasks):
        rs = [r for r in records if r["task_index"] == ti]
        if not rs:
            continue
        row = {"task_index": ti, "name": rs[0]["name"], "type": t["type"], "runs": len(rs),
               "ok_runs": sum(1 for r in rs if r["ok"]),
               "wall_s_total": sum(r["wall_s"] for r in rs), "wall_s_avg": statistics.fmean(r["wall_s"] for r in rs),
               "active_s_total": sum(r.get("active_s", 0) for r in rs)}
        if t["type"] == "sweep":
            ok = [r["metrics"] for r in rs if r["ok"]]
            if ok:
                row["rate_avg"] = statistics.fmean(m["rate"] for m in ok)
                row["sweeps_total"] = sum(m["sweeps"] for m in ok)
                row["scan_mhz_s_avg"] = statistics.fmean(m["scan_mhz_s"] for m in ok)
                row["setup_ms_avg"] = statistics.fmean(m["setup_ms"] or 0 for m in ok)
                row["plan_ms_avg"] = statistics.fmean(m["plan_ms"] or 0 for m in ok)
                row["span_mhz"] = ok[0]["span_mhz"]
                row["rbw"] = ok[0]["rbw"]
                row["engine"] = ok[0]["engine"]
        elif t["type"] == "iq":
            ok = [r["metrics"] for r in rs if r["ok"]]
            if ok:
                row["MBps_avg"] = statistics.fmean(m["avg_MBps"] or 0 for m in ok)
                row["bytes_total"] = sum(m["bytes"] or 0 for m in ok)
                row["overruns"] = sum(m["overruns"] or 0 for m in ok)
        per_task.append(row)
    active = sum(r.get("active_s", 0) for r in records)
    sweeps_total = sum((r.get("metrics") or {}).get("sweeps") or 0 for r in records if r["type"] == "sweep")
    sweep_active = sum(r.get("active_s", 0) for r in records if r["type"] == "sweep")
    mhz_total = sum(((r.get("metrics") or {}).get("sweeps") or 0) * ((r.get("metrics") or {}).get("span_mhz") or 0)
                    for r in records if r["type"] == "sweep")
    return {
        "total_s": total, "tasks_run": len(records), "tasks_ok": sum(1 for r in records if r["ok"]),
        "active_s": active, "overhead_s": total - active,
        "efficiency_pct": 100.0 * active / total if total > 0 else 0,
        "sweeps_total": sweeps_total, "sweep_active_s": sweep_active,
        "overall_sweep_rate": sweeps_total / total if total > 0 else 0,
        "active_sweep_rate": sweeps_total / sweep_active if sweep_active > 0 else 0,
        "scanned_mhz_total": mhz_total, "overall_scan_mhz_s": mhz_total / total if total > 0 else 0,
        "per_task": per_task,
    }


@routes.post("/api/chains/run")
async def api_chain_run(request):
    chain = await request.json()
    try:
        validate_chain(chain)
    except ValueError as e:
        return jerr(str(e))
    title = f"任務串：{chain.get('name') or '未命名'}"

    async def fn(job: Job):
        res = await run_chain(job, chain)
        return save_result("chain", title, chain, res)

    job = await jobs.start("device", "chain", title, fn)
    return jresp({"job": job.to_dict()})


@routes.get("/api/chains")
async def api_chains(request):
    out = []
    for p in sorted(CHAINS_DIR.glob("*.json")):
        try:
            out.append(json.loads(p.read_text()))
        except Exception:
            continue
    return jresp(out)


@routes.post("/api/chains")
async def api_chain_save(request):
    chain = await request.json()
    name = safe_name(chain.get("name") or "chain")
    chain["name"] = name
    chain["saved"] = time.time()
    (CHAINS_DIR / f"{name}.json").write_text(json.dumps(chain, ensure_ascii=False, indent=1))
    return jresp({"ok": True, "name": name})


@routes.delete("/api/chains/{name}")
async def api_chain_del(request):
    (CHAINS_DIR / f"{safe_name(request.match_info['name'])}.json").unlink(missing_ok=True)
    return jresp({"ok": True})


# ---------------------------------------------------------------- 結果
@routes.get("/api/results")
async def api_results(request):
    kind = request.query.get("kind")
    out = []
    for p in sorted(RESULTS_DIR.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True):
        try:
            d = json.loads(p.read_text())
        except Exception:
            continue
        if kind and d.get("kind") not in kind.split(","):
            continue
        out.append({"id": d["id"], "kind": d["kind"], "title": d.get("title"), "created": d.get("created"),
                    "n": len(d.get("points") or d.get("records") or d.get("rows") or [])})
    return jresp(out)


@routes.get("/api/results/{id}")
async def api_result(request):
    p = RESULTS_DIR / f"{safe_name(request.match_info['id'])}.json"
    if not p.exists():
        return jerr("not found", 404)
    return web.Response(text=p.read_text(), content_type="application/json")


@routes.delete("/api/results/{id}")
async def api_result_del(request):
    (RESULTS_DIR / f"{safe_name(request.match_info['id'])}.json").unlink(missing_ok=True)
    return jresp({"ok": True})


@routes.get("/api/results/{id}/csv")
async def api_result_csv(request):
    p = RESULTS_DIR / f"{safe_name(request.match_info['id'])}.json"
    if not p.exists():
        return jerr("not found", 404)
    d = json.loads(p.read_text())
    rows = []
    if d.get("points"):
        for pt in d["points"]:
            rows.append({"series": pt["series"], "x": pt["x"], "repeat": pt["repeat"],
                         **{k: v for k, v in pt["m"].items() if not isinstance(v, (list, dict))}})
    elif d.get("records"):
        for r in d["records"]:
            rows.append({k: v for k, v in r.items() if k != "metrics"} |
                        {f"m_{k}": v for k, v in (r.get("metrics") or {}).items()
                         if not isinstance(v, (list, dict))})
    elif d.get("rows"):
        rows = d["rows"]
    elif d.get("metrics"):
        rows = [{k: v for k, v in d["metrics"].items() if not isinstance(v, (list, dict))}]
    buf = io.StringIO()
    if rows:
        keys = []
        for r in rows:
            for k in r:
                if k not in keys:
                    keys.append(k)
        w = csv.DictWriter(buf, fieldnames=keys)
        w.writeheader()
        w.writerows(rows)
    return web.Response(text="﻿" + buf.getvalue(), content_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{d["id"]}.csv"'})


# ---------------------------------------------------------------- WebSocket
@routes.get("/ws")
async def ws_handler(request):
    ws = web.WebSocketResponse(heartbeat=20, max_msg_size=1 << 24)
    await ws.prepare(request)
    hub.clients.add(ws)
    try:
        await ws.send_str(json.dumps({"type": "hello", "status": status_dict()}, default=str))
        async for msg in ws:
            if msg.type == WSMsgType.ERROR:
                break
    finally:
        hub.clients.discard(ws)
    return ws


# ====================================================================== 背景迴圈
async def sys_loop(app):
    sampler = core.SysSampler()
    k = 0
    try:
        while True:
            await asyncio.sleep(1.0)
            msg = {"type": "sys", **sampler.sample()}
            if k % 3 == 0:
                usb = core.find_usb_devices()
                holders = core.find_device_holders([u["devpath"] for u in usb if "devpath" in u])
                msg["device"] = {"present": bool(usb), "holders": mark_holders(holders),
                                 "speed": usb[0].get("speed") if usb else None}
            k += 1
            await hub.send(msg)
    except asyncio.CancelledError:
        pass


async def on_startup(app):
    app["sys_task"] = asyncio.create_task(sys_loop(app))


async def on_cleanup(app):
    app["sys_task"].cancel()
    for slot in ("device", "cpu"):
        await jobs.stop(slot)
        j = jobs.slots.get(slot)
        if j and j.task:
            try:
                await asyncio.wait_for(j.task, timeout=8)
            except Exception:
                pass


@web.middleware
async def no_cache(request, handler):
    resp = await handler(request)
    if request.path == "/" or request.path.startswith("/static"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


def make_app():
    app = web.Application(client_max_size=32 * 1024 * 1024, middlewares=[no_cache])
    app.add_routes(routes)
    app.router.add_static("/static", WEB_DIR)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    return app


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8088)
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    web.run_app(make_app(), host=a.host, port=a.port, access_log=None)
