# HackRF Monitor

![alt text](asset/image-5.png)

HackRF 的網頁監控系統，著重在 **sweep** 的速度量測與控制。以 `hackrf/host/hackrf-tools/src/hackrf_sweep.c` 為基礎，改寫成可量測各階段耗時的 `hrfmon_sweep`，前端用瀏覽器操作。

## 啟動

```bash
cd /home/iwave/git_repo/HackRF_Monitor && ./run.sh
```

開啟 `http://<Pi 的 IP>:8088/`（可用 `PORT=9000 ./run.sh` 改 port）。`run.sh` 會在需要時建立 `.venv`、安裝 `aiohttp`/`numpy`，並編譯 `native/` 的 C 工具到 `bin/`。

> HackRF 同時只能被一個程式開啟。`ismartwave-base.service` 執行時，本系統的 sweep / IQ / 測試會回報 `Resource busy`，頁面頂端會顯示佔用的 PID 與指令。需要先 `sudo systemctl stop ismartwave-base`，測完再 `start`。

## 架構

```
native/hrfmon_sweep.c   sweep 工具 (hackrf_sweep 改寫)
native/hrfmon_fft.c     wisdom 建立 / FFT 基準測試 / 內建 FFT 驗證 (不需裝置)
native/fft_builtin.h    不依賴 FFTW 的 FFT (mixed-radix + Bluestein)
backend/core.py         子程序執行、裝置資訊、IQ 分析
backend/server.py       aiohttp REST API + WebSocket + 任務管理
web/                    前端 (原生 JS + Chart.js，已本地化，不需外網)
data/                   wisdom/ results/ iq/ chains/ sweeps/
```

### hrfmon_sweep 與 hackrf_sweep 的差異

- `-E fftw|builtin|none`：FFT 引擎。`builtin` = 不使用 FFTW 的內建 FFT；`none` = 不做 FFT，只收資料（量硬體/USB 上限）
- `-P` plan 等級、`-W` 匯入 wisdom、`-X` 結束時匯出 wisdom；啟動時會用 `FFTW_WISDOM_ONLY` 檢查 wisdom 是否命中
- stderr 每 500 ms 輸出 JSON 統計：sweep 速度、USB MB/s、FFT 平均時間、FFT 佔用比例、CPU、plan/開裝置/啟動耗時
- stdout 輸出整段 sweep 的頻譜 frame（max-pooling 降採樣、限制 fps，在主執行緒寫出，不阻塞 USB callback）
- `-r` 可另存與 `hackrf_sweep -B` 相同格式的二進位檔
- RBW → FFT 大小的換算與 bin 選取和原版完全相同

## 頁面功能

| 頁面 | 內容 |
|---|---|
| 總覽 | 裝置資訊 (board/韌體/API/硬體版本/USB)、軟體版本、主機、即時 sweep 速度與 USB 傳輸圖、系統負載、任務歷史 |
| 即時 Sweep | 多頻段、RBW、增益、引擎/plan/wisdom 設定；頻譜 (即時/max hold/平均)、瀑布圖、峰值；執行摘要；另存檔案 |
| IQ 擷取 | 透過 `hackrf_transfer` 擷取；PSD、時域 I/Q、星座圖、每秒傳輸率、overrun、DC/IQ 不平衡；下載 .iq (int8) |
| FFTW / Wisdom | 選擇等級 (estimate/measure/patient/exhaustive) 與 RBW 建立 wisdom、合併既有 wisdom、匯出/匯入/檢視；FFT 純運算基準測試 |
| 效能測試 | ① RBW 速度 (無 FFTW：內建 FFT / 不做 FFT)　② RBW 速度 (FFTW：plan 等級 × wisdom)　③ 固定 RBW 的頻寬速度 |
| 任務串 | 組合 Sweep / IQ / 延遲任務，可設重複與整串迴圈；整體與各別速度、開銷、時間軸；儲存/匯入/匯出 |
| 歷史紀錄 | 所有結果、CSV/JSON 匯出、多筆測試疊圖比較 |

總攬

![alt text](asset/image-7.png)

即時 sweep

![alt text](asset/image-6.png)

IQ 擷取

![alt text](asset/image.png)

FFTW/Wisdom

![alt text](asset/image-1.png)

效能測試

![alt text](asset/image-2.png)

任務串

![alt text](asset/image-3.png)

歷史紀錄

![alt text](asset/image-4.png)


## 實機量測參考 (Raspberry Pi 5 + HackRF Pro, 2026-12-10)

- sweep 速度受 USB 20 MB/s 限制：1 GHz 頻寬約 12.2 sweeps/s、掃描速度約 12 GHz/s，與 RBW、引擎無關（只要 FFT 跟得上）
- RBW 2445 Hz (N=8180) 時 FFT 佔用：內建 FFT 96%、FFTW estimate 62%、FFTW measure+wisdom 42%
- FFTW measure 在 Pi 上建立 N=2004/8180 的 plan 需 33 / 47 秒；有 wisdom 後 < 1 ms
- IQ 10 Msps 無 overrun；20 Msps 寫入 SD 卡時會有 overrun
