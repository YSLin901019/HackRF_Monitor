/*
 * hrfmon_sweep - HackRF Monitor 專用 sweep 工具
 *
 * 以 hackrf/host/hackrf-tools/src/hackrf_sweep.c 為基礎改寫，增加：
 *   - FFT 引擎選擇：fftw (可選 plan 等級 / wisdom) / builtin (不使用 FFTW) / none (不做 FFT)
 *   - 詳細計時：FFT 時間、callback 時間、每次 sweep 時間、USB 傳輸率、CPU 使用
 *   - 以 JSON line 在 stderr 輸出狀態 (init / open / streaming / stats / done / error)
 *   - 以二進位 frame 在 stdout 輸出整段 sweep 頻譜 (max-pooling 降採樣、限制 fps)
 *   - 可另存 hackrf_sweep -B 相容的二進位檔 (-r)
 *
 * Frame 格式 (little endian)：
 *   char[4]  "HRFM"
 *   uint32   n_points
 *   uint64   sweep_index
 *   double   timestamp (unix 秒)
 *   double   freq_start_hz
 *   double   freq_stop_hz
 *   float    db[n_points]
 */
#include <hackrf.h>

#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <getopt.h>
#include <time.h>
#include <math.h>
#include <signal.h>
#include <unistd.h>
#include <errno.h>
#include <inttypes.h>
#include <pthread.h>
#include <sys/time.h>
#include <sys/resource.h>
#include <fftw3.h>

#include "fft_builtin.h"

#define FREQ_ONE_MHZ                      (1000000ull)
#define FREQ_MAX_MHZ                      (7250)
#define DEFAULT_SAMPLE_RATE_HZ            (20000000)
#define DEFAULT_BASEBAND_FILTER_BANDWIDTH (15000000)
#define TUNE_STEP                         (DEFAULT_SAMPLE_RATE_HZ / FREQ_ONE_MHZ)
#define OFFSET                            7500000
#define BLOCKS_PER_TRANSFER               16

enum { ENG_FFTW = 0, ENG_BUILTIN = 1, ENG_NONE = 2 };
static const char* engine_names[] = {"fftw", "builtin", "none"};

/* ---------- 設定 ---------- */
static int engine = ENG_FFTW;
static int num_ranges = 0;
static uint16_t frequencies[MAX_SWEEP_RANGES * 2];
static int range_steps[MAX_SWEEP_RANGES];
static uint64_t range_bin_offset[MAX_SWEEP_RANGES];
static uint64_t total_bins = 0;
static int num_fft_bins = 20;
static double fft_bin_width;
static uint32_t num_sweeps = 0;
static bool finite_mode = false;
static bool one_shot = false;
static double time_limit = 0;
static int max_points = 2048;
static double max_fps = 10.0;
static int stats_ms = 500;

/* ---------- 執行狀態 ---------- */
static volatile bool do_exit = false;
static FILE* binfile = NULL;
static volatile uint64_t byte_count_total = 0;
static volatile uint64_t byte_count_interval = 0;
static volatile uint64_t sweep_count = 0;
static volatile uint64_t block_count = 0;
static volatile uint64_t fft_count = 0;
static volatile double fft_time_total = 0;  /* 秒 */
static volatile double cb_time_total = 0;   /* 秒 */
static volatile double sweep_ms_last = 0, sweep_ms_min = 1e30, sweep_ms_max = 0;
static double t_sweep_prev = 0;
static bool sweep_started = false;

static fftwf_complex* fftwIn = NULL;
static fftwf_complex* fftwOut = NULL;
static fftwf_plan fftwPlan = NULL;
static bfft* bplan = NULL;
static float* pwr;
static float* window_fn;

/* 兩個 sweep buffer：callback 寫入 sweep_buf，完成時與 ready_buf 交換 */
static float* sweep_buf = NULL;
static float* ready_buf = NULL;
static pthread_mutex_t ready_lock = PTHREAD_MUTEX_INITIALIZER;
static volatile int ready_flag = 0;
static uint64_t ready_index = 0;
static double ready_time = 0;
static double last_frame_time = 0;
static float* frame_out = NULL;

static double t_process_start;

static double now_mono(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec + ts.tv_nsec * 1e-9;
}

static double now_unix(void)
{
	struct timeval tv;
	gettimeofday(&tv, NULL);
	return tv.tv_sec + tv.tv_usec * 1e-6;
}

static void json_escape(char* dst, size_t n, const char* src)
{
	size_t j = 0;
	for (size_t i = 0; src && src[i] && j + 2 < n; i++) {
		char c = src[i];
		if (c == '"' || c == '\\') {
			dst[j++] = '\\';
			dst[j++] = c;
		} else if ((unsigned char) c < 0x20) {
			dst[j++] = ' ';
		} else {
			dst[j++] = c;
		}
	}
	dst[j] = 0;
}

static void emit_error(const char* msg, int code)
{
	char esc[512];
	json_escape(esc, sizeof(esc), msg);
	fprintf(stderr, "{\"type\":\"error\",\"msg\":\"%s\",\"code\":%d}\n", esc, code);
	fflush(stderr);
}

static void cpu_times(double* user, double* sys)
{
	struct rusage ru;
	getrusage(RUSAGE_SELF, &ru);
	*user = ru.ru_utime.tv_sec + ru.ru_utime.tv_usec * 1e-6;
	*sys = ru.ru_stime.tv_sec + ru.ru_stime.tv_usec * 1e-6;
}

static inline float log_power(const float* c, float scale)
{
	float re = c[0] * scale;
	float im = c[1] * scale;
	float magsq = re * re + im * im;
	return (float) (log2f(magsq) * 10.0f / log2f(10.0f));
}

static int range_of_freq(uint64_t f)
{
	for (int i = 0; i < num_ranges; i++) {
		uint64_t lo = (uint64_t) frequencies[2 * i] * FREQ_ONE_MHZ;
		uint64_t hi = (uint64_t) frequencies[2 * i + 1] * FREQ_ONE_MHZ;
		if (f >= lo && f < hi)
			return i;
	}
	return -1;
}

static void store_segment(uint64_t seg_start_hz, const float* src, int n)
{
	if (!sweep_buf)
		return;
	int r = range_of_freq(seg_start_hz);
	if (r < 0)
		return;
	uint64_t lo = (uint64_t) frequencies[2 * r] * FREQ_ONE_MHZ;
	int64_t idx = (int64_t) llround((double) (seg_start_hz - lo) / fft_bin_width);
	uint64_t range_bins = (uint64_t) range_steps[r] * num_fft_bins;
	if (idx < 0)
		return;
	if ((uint64_t) idx + n > range_bins)
		n = (int) (range_bins - idx);
	if (n <= 0)
		return;
	memcpy(sweep_buf + range_bin_offset[r] + idx, src, sizeof(float) * n);
}

static void on_sweep_complete(void)
{
	double t = now_mono();
	if (t_sweep_prev > 0) {
		double ms = (t - t_sweep_prev) * 1000.0;
		sweep_ms_last = ms;
		if (ms < sweep_ms_min)
			sweep_ms_min = ms;
		if (ms > sweep_ms_max)
			sweep_ms_max = ms;
	}
	t_sweep_prev = t;

	if (engine == ENG_NONE || max_points <= 0)
		return;
	bool force = do_exit; /* 最後一個 sweep 一定送出 */
	if (!force && max_fps > 0 && (t - last_frame_time) < 1.0 / max_fps)
		return;
	if (pthread_mutex_trylock(&ready_lock) != 0)
		return;
	if (!ready_flag) {
		float* tmp = ready_buf;
		ready_buf = sweep_buf;
		sweep_buf = tmp;
		ready_index = sweep_count;
		ready_time = now_unix();
		ready_flag = 1;
		last_frame_time = t;
	}
	pthread_mutex_unlock(&ready_lock);
}

static int rx_callback(hackrf_transfer* transfer)
{
	int8_t* buf;
	uint8_t* ubuf;
	uint64_t frequency;
	int i, j;
	double t_cb0 = now_mono();

	if (do_exit)
		return 0;

	byte_count_total += transfer->valid_length;
	byte_count_interval += transfer->valid_length;
	buf = (int8_t*) transfer->buffer;
	for (j = 0; j < BLOCKS_PER_TRANSFER; j++) {
		ubuf = (uint8_t*) buf;
		if (ubuf[0] == 0x7F && ubuf[1] == 0x7F) {
			frequency = ((uint64_t) (ubuf[9]) << 56) | ((uint64_t) (ubuf[8]) << 48) |
				((uint64_t) (ubuf[7]) << 40) | ((uint64_t) (ubuf[6]) << 32) |
				((uint64_t) (ubuf[5]) << 24) | ((uint64_t) (ubuf[4]) << 16) |
				((uint64_t) (ubuf[3]) << 8) | ubuf[2];
		} else {
			buf += BYTES_PER_BLOCK;
			continue;
		}
		if (frequency == (uint64_t) (FREQ_ONE_MHZ * frequencies[0])) {
			if (sweep_started) {
				sweep_count++;
				if (one_shot || (finite_mode && sweep_count >= num_sweeps))
					do_exit = true;
				on_sweep_complete();
			}
			sweep_started = true;
		}
		if (do_exit)
			break;
		if (!sweep_started || (FREQ_MAX_MHZ * FREQ_ONE_MHZ) < frequency) {
			buf += BYTES_PER_BLOCK;
			continue;
		}
		block_count++;
		if (engine == ENG_NONE) {
			buf += BYTES_PER_BLOCK;
			continue;
		}

		double t_fft0 = now_mono();
		buf += BYTES_PER_BLOCK - (num_fft_bins * 2);
		for (i = 0; i < num_fft_bins; i++) {
			fftwIn[i][0] = buf[i * 2] * window_fn[i] * (1.0f / 128.0f);
			fftwIn[i][1] = buf[i * 2 + 1] * window_fn[i] * (1.0f / 128.0f);
		}
		buf += num_fft_bins * 2;
		if (engine == ENG_FFTW)
			fftwf_execute(fftwPlan);
		else
			bfft_exec(bplan, fftwIn, fftwOut);
		for (i = 0; i < num_fft_bins; i++)
			pwr[i] = log_power(fftwOut[i], 1.0f / num_fft_bins);
		fft_time_total += now_mono() - t_fft0;
		fft_count++;

		/* 與 hackrf_sweep 相同的 bin 選取 */
		const float* lo_part = &pwr[1 + (num_fft_bins * 5) / 8];
		const float* hi_part = &pwr[1 + num_fft_bins / 8];
		store_segment(frequency, lo_part, num_fft_bins / 4);
		store_segment(frequency + DEFAULT_SAMPLE_RATE_HZ / 2, hi_part, num_fft_bins / 4);

		if (binfile) {
			uint32_t record_length = 2 * sizeof(uint64_t) + (num_fft_bins / 4) * sizeof(float);
			uint64_t be;
			fwrite(&record_length, sizeof(record_length), 1, binfile);
			be = frequency;
			fwrite(&be, sizeof(be), 1, binfile);
			be = frequency + DEFAULT_SAMPLE_RATE_HZ / 4;
			fwrite(&be, sizeof(be), 1, binfile);
			fwrite(lo_part, sizeof(float), num_fft_bins / 4, binfile);
			fwrite(&record_length, sizeof(record_length), 1, binfile);
			be = frequency + DEFAULT_SAMPLE_RATE_HZ / 2;
			fwrite(&be, sizeof(be), 1, binfile);
			be = frequency + (DEFAULT_SAMPLE_RATE_HZ * 3) / 4;
			fwrite(&be, sizeof(be), 1, binfile);
			fwrite(hi_part, sizeof(float), num_fft_bins / 4, binfile);
		}
	}
	cb_time_total += now_mono() - t_cb0;
	return 0;
}

/* 將 ready_buf 以 max-pooling 降採樣後寫到 stdout */
static void flush_frame(void)
{
	pthread_mutex_lock(&ready_lock);
	if (!ready_flag) {
		pthread_mutex_unlock(&ready_lock);
		return;
	}
	uint64_t n_in = total_bins;
	uint32_t n_out = (uint32_t) ((uint64_t) max_points < n_in ? (uint64_t) max_points : n_in);
	for (uint32_t k = 0; k < n_out; k++) {
		uint64_t a = (uint64_t) ((double) k * n_in / n_out);
		uint64_t b = (uint64_t) ((double) (k + 1) * n_in / n_out);
		if (b <= a)
			b = a + 1;
		float m = -INFINITY;
		for (uint64_t x = a; x < b; x++)
			if (ready_buf[x] > m)
				m = ready_buf[x];
		frame_out[k] = m;
	}
	uint64_t idx = ready_index;
	double ts = ready_time;
	ready_flag = 0;
	pthread_mutex_unlock(&ready_lock);

	double f0 = (double) frequencies[0] * FREQ_ONE_MHZ;
	double f1 = (double) frequencies[2 * (num_ranges - 1) + 1] * FREQ_ONE_MHZ;
	fwrite("HRFM", 1, 4, stdout);
	fwrite(&n_out, sizeof(n_out), 1, stdout);
	fwrite(&idx, sizeof(idx), 1, stdout);
	fwrite(&ts, sizeof(ts), 1, stdout);
	fwrite(&f0, sizeof(f0), 1, stdout);
	fwrite(&f1, sizeof(f1), 1, stdout);
	fwrite(frame_out, sizeof(float), n_out, stdout);
	fflush(stdout);
}

static void emit_stats(const char* type, double t_stream0, double* t_prev, uint64_t* sweeps_prev, int exit_code, const char* reason)
{
	double t = now_mono();
	double elapsed = t - t_stream0;
	double dt = t - *t_prev;
	double cu, cs;
	cpu_times(&cu, &cs);
	uint64_t sc = sweep_count;
	uint64_t bi = byte_count_interval;
	byte_count_interval = 0;
	double inst_rate = dt > 0 ? (sc - *sweeps_prev) / dt : 0;
	double rate = elapsed > 0 ? sc / elapsed : 0;
	double usb = dt > 0 ? bi / dt / 1e6 : 0;
	double fft_avg_us = fft_count ? fft_time_total / fft_count * 1e6 : 0;
	fprintf(stderr,
		"{\"type\":\"%s\",\"elapsed\":%.4f,\"sweeps\":%" PRIu64 ",\"rate\":%.4f,\"inst_rate\":%.4f,"
		"\"usb_bytes\":%" PRIu64 ",\"usb_MBps\":%.3f,\"usb_avg_MBps\":%.3f,\"blocks\":%" PRIu64 ","
		"\"fft_count\":%" PRIu64 ",\"fft_avg_us\":%.3f,\"fft_total_s\":%.4f,\"cb_total_s\":%.4f,"
		"\"cpu_user_s\":%.4f,\"cpu_sys_s\":%.4f,\"sweep_ms_last\":%.3f,\"sweep_ms_min\":%.3f,\"sweep_ms_max\":%.3f,"
		"\"wall_s\":%.4f",
		type, elapsed, sc, rate, inst_rate, (uint64_t) byte_count_total, usb,
		elapsed > 0 ? byte_count_total / elapsed / 1e6 : 0, (uint64_t) block_count,
		(uint64_t) fft_count, fft_avg_us, (double) fft_time_total, (double) cb_time_total,
		cu, cs, (double) sweep_ms_last, sweep_ms_min > 1e29 ? 0 : (double) sweep_ms_min,
		(double) sweep_ms_max, t - t_process_start);
	if (reason)
		fprintf(stderr, ",\"exit\":%d,\"reason\":\"%s\"", exit_code, reason);
	fprintf(stderr, "}\n");
	fflush(stderr);
	*t_prev = t;
	*sweeps_prev = sc;
}

static void sig_handler(int signum)
{
	(void) signum;
	do_exit = true;
}

static void usage(void)
{
	fprintf(stderr,
		"Usage: hrfmon_sweep [options]\n"
		"\t-d serial      HackRF 序號\n"
		"\t-a 0|1         RF amp\n"
		"\t-p 0|1         antenna power\n"
		"\t-l gain        LNA gain 0-40 (8dB step)\n"
		"\t-g gain        VGA gain 0-62 (2dB step)\n"
		"\t-f min:max     頻率範圍 MHz (可多次)\n"
		"\t-w bin_width   RBW Hz 2445-5000000\n"
		"\t-N n           sweep 次數\n"
		"\t-t sec         時間上限 (秒)\n"
		"\t-1             one shot\n"
		"\t-E engine      fftw | builtin | none\n"
		"\t-P plan        estimate | measure | patient | exhaustive\n"
		"\t-W file        匯入 FFTW wisdom\n"
		"\t-X file        結束時匯出 FFTW wisdom\n"
		"\t-Y             匯入系統 wisdom\n"
		"\t-r file        另存 hackrf_sweep -B 格式\n"
		"\t-M n           frame 最大點數 (0 = 不輸出 frame)\n"
		"\t-R fps         frame 最大輸出率\n"
		"\t-S ms          stats 輸出間隔\n");
}

int main(int argc, char** argv)
{
	int opt, i, result;
	const char* serial_number = NULL;
	const char* bin_path = NULL;
	const char* wisdom_in = NULL;
	const char* wisdom_out = NULL;
	bool system_wisdom = false;
	bool amp = false, antenna = false;
	uint32_t amp_enable = 0, antenna_enable = 0;
	uint32_t lna_gain = 16, vga_gain = 20;
	uint32_t requested_bin_width = 1000000;
	int plan_flag = FFTW_MEASURE;
	const char* plan_name = "measure";
	int exit_code = EXIT_SUCCESS;
	const char* reason = "completed";

	t_process_start = now_mono();
	setvbuf(stderr, NULL, _IOLBF, 0);

	while ((opt = getopt(argc, argv, "d:a:p:l:g:f:w:N:t:1E:P:W:X:Yr:M:R:S:h")) != -1) {
		switch (opt) {
		case 'd':
			serial_number = optarg;
			break;
		case 'a':
			amp = true;
			amp_enable = atoi(optarg) ? 1 : 0;
			break;
		case 'p':
			antenna = true;
			antenna_enable = atoi(optarg) ? 1 : 0;
			break;
		case 'l':
			lna_gain = (uint32_t) atoi(optarg);
			break;
		case 'g':
			vga_gain = (uint32_t) atoi(optarg);
			break;
		case 'f': {
			unsigned a, b;
			if (sscanf(optarg, "%u:%u", &a, &b) != 2 || a >= b || b > FREQ_MAX_MHZ) {
				emit_error("invalid frequency range (-f min:max, MHz)", 1);
				return EXIT_FAILURE;
			}
			if (num_ranges >= MAX_SWEEP_RANGES) {
				emit_error("too many frequency ranges", 1);
				return EXIT_FAILURE;
			}
			frequencies[2 * num_ranges] = (uint16_t) a;
			frequencies[2 * num_ranges + 1] = (uint16_t) b;
			num_ranges++;
			break;
		}
		case 'w':
			requested_bin_width = (uint32_t) strtoul(optarg, NULL, 10);
			break;
		case 'N':
			finite_mode = true;
			num_sweeps = (uint32_t) strtoul(optarg, NULL, 10);
			break;
		case 't':
			time_limit = atof(optarg);
			break;
		case '1':
			one_shot = true;
			break;
		case 'E':
			if (!strcmp(optarg, "fftw"))
				engine = ENG_FFTW;
			else if (!strcmp(optarg, "builtin"))
				engine = ENG_BUILTIN;
			else if (!strcmp(optarg, "none"))
				engine = ENG_NONE;
			else {
				emit_error("unknown engine", 1);
				return EXIT_FAILURE;
			}
			break;
		case 'P':
			plan_name = optarg;
			if (!strcmp(optarg, "estimate"))
				plan_flag = FFTW_ESTIMATE;
			else if (!strcmp(optarg, "measure"))
				plan_flag = FFTW_MEASURE;
			else if (!strcmp(optarg, "patient"))
				plan_flag = FFTW_PATIENT;
			else if (!strcmp(optarg, "exhaustive"))
				plan_flag = FFTW_EXHAUSTIVE;
			else {
				emit_error("unknown plan type", 1);
				return EXIT_FAILURE;
			}
			break;
		case 'W':
			wisdom_in = optarg;
			break;
		case 'X':
			wisdom_out = optarg;
			break;
		case 'Y':
			system_wisdom = true;
			break;
		case 'r':
			bin_path = optarg;
			break;
		case 'M':
			max_points = atoi(optarg);
			break;
		case 'R':
			max_fps = atof(optarg);
			break;
		case 'S':
			stats_ms = atoi(optarg);
			if (stats_ms < 50)
				stats_ms = 50;
			break;
		default:
			usage();
			return EXIT_FAILURE;
		}
	}

	if (num_ranges == 0) {
		frequencies[0] = 0;
		frequencies[1] = 6000;
		num_ranges = 1;
	}
	if (requested_bin_width == 0) {
		emit_error("invalid bin width", 1);
		return EXIT_FAILURE;
	}
	num_fft_bins = DEFAULT_SAMPLE_RATE_HZ / requested_bin_width;
	if (num_fft_bins < 4) {
		emit_error("FFT bin width (-w) must be no more than 5000000", 1);
		return EXIT_FAILURE;
	}
	if (num_fft_bins > 8180) {
		emit_error("FFT bin width (-w) must be no less than 2445", 1);
		return EXIT_FAILURE;
	}
	while ((num_fft_bins + 4) % 8)
		num_fft_bins++;
	fft_bin_width = (double) DEFAULT_SAMPLE_RATE_HZ / num_fft_bins;

	/* 頻率範圍對齊 20 MHz 步進 */
	total_bins = 0;
	for (i = 0; i < num_ranges; i++) {
		range_steps[i] = 1 + (frequencies[2 * i + 1] - frequencies[2 * i] - 1) / TUNE_STEP;
		frequencies[2 * i + 1] = (uint16_t) (frequencies[2 * i] + range_steps[i] * TUNE_STEP);
		range_bin_offset[i] = total_bins;
		total_bins += (uint64_t) range_steps[i] * num_fft_bins;
	}

	/* ---------- FFT 準備 ---------- */
	fftwIn = (fftwf_complex*) fftwf_malloc(sizeof(fftwf_complex) * num_fft_bins);
	fftwOut = (fftwf_complex*) fftwf_malloc(sizeof(fftwf_complex) * num_fft_bins);
	pwr = (float*) fftwf_malloc(sizeof(float) * num_fft_bins);
	window_fn = (float*) fftwf_malloc(sizeof(float) * num_fft_bins);
	for (i = 0; i < num_fft_bins; i++)
		window_fn[i] = (float) (0.5f * (1.0f - cos(2 * M_PI * i / (num_fft_bins - 1))));
	memset(fftwIn, 0, sizeof(fftwf_complex) * num_fft_bins);

	bool wisdom_imported = false;
	bool wisdom_hit = false;
	double plan_ms = 0;
	const char* fft_impl = "-";
	if (engine == ENG_FFTW) {
		if (wisdom_in)
			wisdom_imported = fftwf_import_wisdom_from_filename(wisdom_in) != 0;
		if (system_wisdom)
			wisdom_imported |= fftwf_import_system_wisdom() != 0;
		/* 檢查 wisdom 是否已涵蓋此大小 */
		fftwf_plan probe = fftwf_plan_dft_1d(num_fft_bins, fftwIn, fftwOut, FFTW_FORWARD, plan_flag | FFTW_WISDOM_ONLY);
		if (probe) {
			wisdom_hit = true;
			fftwf_destroy_plan(probe);
		}
		double tp = now_mono();
		fftwPlan = fftwf_plan_dft_1d(num_fft_bins, fftwIn, fftwOut, FFTW_FORWARD, plan_flag);
		plan_ms = (now_mono() - tp) * 1000.0;
		memset(fftwIn, 0, sizeof(fftwf_complex) * num_fft_bins);
		fftwf_execute(fftwPlan);
		fft_impl = "fftw";
	} else if (engine == ENG_BUILTIN) {
		double tp = now_mono();
		bplan = bfft_alloc(num_fft_bins);
		plan_ms = (now_mono() - tp) * 1000.0;
		bfft_exec(bplan, fftwIn, fftwOut);
		fft_impl = bfft_describe(bplan);
	}

	if (engine != ENG_NONE && max_points > 0) {
		sweep_buf = (float*) malloc(sizeof(float) * total_bins);
		ready_buf = (float*) malloc(sizeof(float) * total_bins);
		frame_out = (float*) malloc(sizeof(float) * ((uint64_t) max_points < total_bins ? (uint64_t) max_points : total_bins));
		if (!sweep_buf || !ready_buf || !frame_out) {
			emit_error("out of memory", 1);
			return EXIT_FAILURE;
		}
		for (uint64_t k = 0; k < total_bins; k++)
			sweep_buf[k] = ready_buf[k] = NAN; /* 尚無資料 (例如 >7250 MHz 的 bin) */
	} else {
		max_points = 0;
	}

	{
		char wesc[512] = "";
		json_escape(wesc, sizeof(wesc), wisdom_in ? wisdom_in : "");
		fprintf(stderr,
			"{\"type\":\"init\",\"engine\":\"%s\",\"fft_impl\":\"%s\",\"plan\":\"%s\",\"fft_size\":%d,"
			"\"bin_width\":%.4f,\"requested_bin_width\":%u,\"wisdom_file\":\"%s\",\"wisdom_imported\":%s,"
			"\"wisdom_hit\":%s,\"plan_ms\":%.4f,\"total_bins\":%" PRIu64 ",\"max_points\":%d,"
			"\"fftw_version\":\"%s\",\"lib_version\":\"%s\",\"lib_release\":\"%s\",\"ranges\":[",
			engine_names[engine], fft_impl, engine == ENG_FFTW ? plan_name : "-", num_fft_bins,
			fft_bin_width, requested_bin_width, wesc, wisdom_imported ? "true" : "false",
			wisdom_hit ? "true" : "false", plan_ms, total_bins, max_points, fftwf_version,
			hackrf_library_version(), hackrf_library_release());
		for (i = 0; i < num_ranges; i++)
			fprintf(stderr, "%s[%u,%u,%d]", i ? "," : "", frequencies[2 * i], frequencies[2 * i + 1], range_steps[i]);
		fprintf(stderr, "]}\n");
	}

	/* ---------- 開啟裝置 ---------- */
	hackrf_device* device = NULL;
	double t_open0 = now_mono();
	result = hackrf_init();
	if (result != HACKRF_SUCCESS) {
		char m[256];
		snprintf(m, sizeof(m), "hackrf_init() failed: %s", hackrf_error_name(result));
		emit_error(m, result);
		return EXIT_FAILURE;
	}
	result = hackrf_open_by_serial(serial_number, &device);
	if (result != HACKRF_SUCCESS) {
		char m[256];
		snprintf(m, sizeof(m), "hackrf_open() failed: %s", hackrf_error_name(result));
		emit_error(m, result);
		hackrf_exit();
		return EXIT_FAILURE;
	}
	fprintf(stderr, "{\"type\":\"open\",\"open_ms\":%.3f}\n", (now_mono() - t_open0) * 1000.0);

	if (bin_path) {
		binfile = fopen(bin_path, "wb");
		if (!binfile) {
			emit_error("failed to open output file", 1);
			hackrf_close(device);
			hackrf_exit();
			return EXIT_FAILURE;
		}
		setvbuf(binfile, NULL, _IOFBF, 1 << 20);
	}

	signal(SIGINT, sig_handler);
	signal(SIGTERM, sig_handler);
	signal(SIGPIPE, SIG_IGN);

	result = hackrf_set_sample_rate_manual(device, DEFAULT_SAMPLE_RATE_HZ, 1);
	result |= hackrf_set_baseband_filter_bandwidth(device, DEFAULT_BASEBAND_FILTER_BANDWIDTH);
	result |= hackrf_set_vga_gain(device, vga_gain);
	result |= hackrf_set_lna_gain(device, lna_gain);
	if (result != HACKRF_SUCCESS) {
		emit_error("failed to configure device (sample rate / filter / gain)", result);
		hackrf_close(device);
		hackrf_exit();
		return EXIT_FAILURE;
	}

	result = hackrf_init_sweep(device, frequencies, num_ranges, BYTES_PER_BLOCK,
				   TUNE_STEP * FREQ_ONE_MHZ, OFFSET, INTERLEAVED);
	if (result != HACKRF_SUCCESS) {
		char m[256];
		snprintf(m, sizeof(m), "hackrf_init_sweep() failed: %s", hackrf_error_name(result));
		emit_error(m, result);
		hackrf_close(device);
		hackrf_exit();
		return EXIT_FAILURE;
	}
	result = hackrf_start_rx_sweep(device, rx_callback, NULL);
	if (result != HACKRF_SUCCESS) {
		char m[256];
		snprintf(m, sizeof(m), "hackrf_start_rx_sweep() failed: %s", hackrf_error_name(result));
		emit_error(m, result);
		hackrf_close(device);
		hackrf_exit();
		return EXIT_FAILURE;
	}
	if (amp)
		hackrf_set_amp_enable(device, (uint8_t) amp_enable);
	if (antenna)
		hackrf_set_antenna_enable(device, (uint8_t) antenna_enable);

	double t_stream0 = now_mono();
	double cu0, cs0;
	cpu_times(&cu0, &cs0);
	fprintf(stderr, "{\"type\":\"streaming\",\"setup_ms\":%.3f,\"cpu_user_s\":%.4f,\"cpu_sys_s\":%.4f}\n",
		(t_stream0 - t_process_start) * 1000.0, cu0, cs0);

	double t_prev = t_stream0, t_last_stats = t_stream0, t_last_data = t_stream0;
	uint64_t sweeps_prev = 0, bytes_seen = 0;
	while ((hackrf_is_streaming(device) == HACKRF_TRUE) && !do_exit) {
		usleep(5000);
		double t = now_mono();
		if (max_points > 0)
			flush_frame();
		if (byte_count_total != bytes_seen) {
			bytes_seen = byte_count_total;
			t_last_data = t;
		} else if (t - t_last_data > 1.5) {
			exit_code = EXIT_FAILURE;
			reason = "no data for 1.5 s";
			emit_error("Couldn't transfer any data for 1.5 seconds", -1);
			break;
		}
		if (time_limit > 0 && (t - t_stream0) >= time_limit) {
			reason = "time limit";
			do_exit = true;
			break;
		}
		if ((t - t_last_stats) * 1000.0 >= stats_ms) {
			emit_stats("stats", t_stream0, &t_prev, &sweeps_prev, 0, NULL);
			t_last_stats = t;
		}
	}
	if (do_exit && exit_code == EXIT_SUCCESS && !strcmp(reason, "completed") &&
	    !(finite_mode && sweep_count >= num_sweeps) && !one_shot)
		reason = "stopped";
	if (exit_code == EXIT_SUCCESS && !do_exit) {
		exit_code = EXIT_FAILURE;
		reason = "streaming stopped";
	}
	do_exit = true;

	/* 先停止 streaming 再輸出最後統計 (不含關閉時間) */
	double t_end_stream = now_mono();
	(void) t_end_stream;
	emit_stats("done", t_stream0, &t_prev, &sweeps_prev, exit_code, reason);

	hackrf_stop_rx(device);
	if (max_points > 0)
		flush_frame();
	hackrf_close(device);
	hackrf_exit();

	if (binfile) {
		fflush(binfile);
		fclose(binfile);
	}
	if (engine == ENG_FFTW && wisdom_out)
		fftwf_export_wisdom_to_filename(wisdom_out);
	if (fftwPlan)
		fftwf_destroy_plan(fftwPlan);
	if (bplan)
		bfft_free(bplan);
	fprintf(stderr, "{\"type\":\"exit\",\"wall_s\":%.4f,\"exit\":%d}\n", now_mono() - t_process_start, exit_code);
	return exit_code;
}
