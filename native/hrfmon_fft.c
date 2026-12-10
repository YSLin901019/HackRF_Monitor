/*
 * hrfmon_fft - FFTW wisdom 建立 / FFT 引擎基準測試 (不需 HackRF 裝置)
 *
 *   hrfmon_fft wisdom -P level -o out.wis [-i in.wis] [-T sec] N1 N2 ...
 *       依序替每個大小建立 plan (與 hackrf_sweep 相同：complex, out-of-place, forward)，
 *       每個大小輸出一行 JSON，最後匯出 wisdom 檔。
 *
 *   hrfmon_fft bench -E fftw|builtin [-P level] [-W wisdom] [-I iters] N1 N2 ...
 *       量測 plan 建立時間與單次 FFT 執行時間 (含 window 與 log power，與 sweep 相同)。
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <math.h>
#include <getopt.h>
#include <sys/stat.h>
#include <fftw3.h>

#include "fft_builtin.h"

static double now_mono(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec + ts.tv_nsec * 1e-9;
}

static int parse_plan(const char* s, int* flag)
{
	if (!strcmp(s, "estimate"))
		*flag = FFTW_ESTIMATE;
	else if (!strcmp(s, "measure"))
		*flag = FFTW_MEASURE;
	else if (!strcmp(s, "patient"))
		*flag = FFTW_PATIENT;
	else if (!strcmp(s, "exhaustive"))
		*flag = FFTW_EXHAUSTIVE;
	else
		return -1;
	return 0;
}

static int cmd_wisdom(int argc, char** argv)
{
	int opt, flag = FFTW_MEASURE;
	const char *out = NULL, *in = NULL, *plan_name = "measure";
	double tlimit = -1;
	while ((opt = getopt(argc, argv, "P:o:i:T:")) != -1) {
		switch (opt) {
		case 'P':
			plan_name = optarg;
			if (parse_plan(optarg, &flag)) {
				fprintf(stderr, "{\"type\":\"error\",\"msg\":\"unknown plan\"}\n");
				return 1;
			}
			break;
		case 'o':
			out = optarg;
			break;
		case 'i':
			in = optarg;
			break;
		case 'T':
			tlimit = atof(optarg);
			break;
		default:
			return 1;
		}
	}
	if (!out) {
		fprintf(stderr, "{\"type\":\"error\",\"msg\":\"missing -o\"}\n");
		return 1;
	}
	int imported = 0;
	if (in)
		imported = fftwf_import_wisdom_from_filename(in);
	if (tlimit > 0)
		fftwf_set_timelimit(tlimit);
	int count = argc - optind;
	printf("{\"type\":\"start\",\"plan\":\"%s\",\"sizes\":%d,\"imported\":%s,\"fftw_version\":\"%s\"}\n",
	       plan_name, count, imported ? "true" : "false", fftwf_version);
	fflush(stdout);
	double t_all = now_mono();
	for (int k = optind; k < argc; k++) {
		int n = atoi(argv[k]);
		if (n < 1)
			continue;
		fftwf_complex* a = fftwf_malloc(sizeof(fftwf_complex) * n);
		fftwf_complex* b = fftwf_malloc(sizeof(fftwf_complex) * n);
		fftwf_plan probe = fftwf_plan_dft_1d(n, a, b, FFTW_FORWARD, flag | FFTW_WISDOM_ONLY);
		int had = probe != NULL;
		if (probe)
			fftwf_destroy_plan(probe);
		double t0 = now_mono();
		fftwf_plan p = fftwf_plan_dft_1d(n, a, b, FFTW_FORWARD, flag);
		double ms = (now_mono() - t0) * 1000.0;
		printf("{\"type\":\"plan\",\"n\":%d,\"ms\":%.3f,\"had_wisdom\":%s,\"index\":%d,\"total\":%d}\n", n, ms,
		       had ? "true" : "false", k - optind + 1, count);
		fflush(stdout);
		fftwf_destroy_plan(p);
		fftwf_free(a);
		fftwf_free(b);
	}
	int ok = fftwf_export_wisdom_to_filename(out);
	struct stat st;
	long sz = (stat(out, &st) == 0) ? (long) st.st_size : -1;
	printf("{\"type\":\"done\",\"ok\":%s,\"file\":\"%s\",\"bytes\":%ld,\"total_ms\":%.3f}\n", ok ? "true" : "false", out, sz,
	       (now_mono() - t_all) * 1000.0);
	return ok ? 0 : 1;
}

static int cmd_bench(int argc, char** argv)
{
	int opt, flag = FFTW_MEASURE, iters = 2000;
	const char *engine = "fftw", *wis = NULL, *plan_name = "measure";
	while ((opt = getopt(argc, argv, "E:P:W:I:")) != -1) {
		switch (opt) {
		case 'E':
			engine = optarg;
			break;
		case 'P':
			plan_name = optarg;
			if (parse_plan(optarg, &flag))
				return 1;
			break;
		case 'W':
			wis = optarg;
			break;
		case 'I':
			iters = atoi(optarg);
			break;
		default:
			return 1;
		}
	}
	int use_fftw = !strcmp(engine, "fftw");
	int imported = 0;
	if (use_fftw && wis)
		imported = fftwf_import_wisdom_from_filename(wis);
	printf("{\"type\":\"start\",\"engine\":\"%s\",\"plan\":\"%s\",\"imported\":%s}\n", engine,
	       use_fftw ? plan_name : "-", imported ? "true" : "false");
	fflush(stdout);
	for (int k = optind; k < argc; k++) {
		int n = atoi(argv[k]), i;
		if (n < 1)
			continue;
		fftwf_complex* a = fftwf_malloc(sizeof(fftwf_complex) * n);
		fftwf_complex* b = fftwf_malloc(sizeof(fftwf_complex) * n);
		float* win = malloc(sizeof(float) * n);
		float* pwr = malloc(sizeof(float) * n);
		signed char* raw = malloc(2 * n);
		for (i = 0; i < n; i++) {
			win[i] = (float) (0.5f * (1.0f - cos(2 * M_PI * i / (n - 1))));
			raw[2 * i] = (signed char) (rand() % 256 - 128);
			raw[2 * i + 1] = (signed char) (rand() % 256 - 128);
		}
		fftwf_plan p = NULL;
		bfft* bp = NULL;
		int hit = 0;
		const char* impl = "fftw";
		double t0 = now_mono();
		if (use_fftw) {
			fftwf_plan probe = fftwf_plan_dft_1d(n, a, b, FFTW_FORWARD, flag | FFTW_WISDOM_ONLY);
			if (probe) {
				hit = 1;
				fftwf_destroy_plan(probe);
			}
			t0 = now_mono();
			p = fftwf_plan_dft_1d(n, a, b, FFTW_FORWARD, flag);
		} else {
			bp = bfft_alloc(n);
			impl = bfft_describe(bp);
		}
		double plan_ms = (now_mono() - t0) * 1000.0;
		int it = iters;
		/* 大尺寸時自動減少次數，避免 bench 過久 */
		if ((double) it * n > 4e7)
			it = (int) (4e7 / n);
		if (it < 20)
			it = 20;
		double best = 1e30, sum = 0;
		volatile float sink = 0;
		for (int r = 0; r < it; r++) {
			double t1 = now_mono();
			for (i = 0; i < n; i++) {
				a[i][0] = raw[2 * i] * win[i] * (1.0f / 128.0f);
				a[i][1] = raw[2 * i + 1] * win[i] * (1.0f / 128.0f);
			}
			if (use_fftw)
				fftwf_execute(p);
			else
				bfft_exec(bp, a, b);
			for (i = 0; i < n; i++) {
				float re = b[i][0] / n, im = b[i][1] / n;
				pwr[i] = log2f(re * re + im * im) * 10.0f / log2f(10.0f);
			}
			double dt = now_mono() - t1;
			sum += dt;
			if (dt < best)
				best = dt;
			sink += pwr[n / 2];
		}
		printf("{\"type\":\"bench\",\"n\":%d,\"impl\":\"%s\",\"plan_ms\":%.4f,\"wisdom_hit\":%s,\"iters\":%d,"
		       "\"avg_us\":%.4f,\"best_us\":%.4f,\"index\":%d,\"total\":%d}\n",
		       n, impl, plan_ms, hit ? "true" : "false", it, sum / it * 1e6, best * 1e6, k - optind + 1,
		       argc - optind);
		fflush(stdout);
		if (p)
			fftwf_destroy_plan(p);
		if (bp)
			bfft_free(bp);
		fftwf_free(a);
		fftwf_free(b);
		free(win);
		free(pwr);
		free(raw);
		(void) sink;
	}
	return 0;
}

/* 驗證內建 FFT 與 FFTW 結果一致 */
static int cmd_verify(int argc, char** argv)
{
	int bad = 0;
	for (int k = 1; k < argc; k++) {
		int n = atoi(argv[k]);
		fftwf_complex* a = fftwf_malloc(sizeof(fftwf_complex) * n);
		fftwf_complex* b = fftwf_malloc(sizeof(fftwf_complex) * n);
		fftwf_complex* c = fftwf_malloc(sizeof(fftwf_complex) * n);
		fftwf_plan p = fftwf_plan_dft_1d(n, a, b, FFTW_FORWARD, FFTW_ESTIMATE);
		for (int i = 0; i < n; i++) {
			a[i][0] = (float) rand() / RAND_MAX - 0.5f;
			a[i][1] = (float) rand() / RAND_MAX - 0.5f;
		}
		bfft* bp = bfft_alloc(n);
		bfft_exec(bp, a, c);
		fftwf_execute(p);
		double err = 0, ref = 0;
		for (int i = 0; i < n; i++) {
			double dr = b[i][0] - c[i][0], di = b[i][1] - c[i][1];
			err += dr * dr + di * di;
			ref += b[i][0] * b[i][0] + b[i][1] * b[i][1];
		}
		double rel = sqrt(err / ref);
		printf("{\"n\":%d,\"impl\":\"%s\",\"rel_err\":%.3e}\n", n, bfft_describe(bp), rel);
		if (rel > 1e-4)
			bad++;
		bfft_free(bp);
		fftwf_destroy_plan(p);
		fftwf_free(a);
		fftwf_free(b);
		fftwf_free(c);
	}
	return bad ? 1 : 0;
}

int main(int argc, char** argv)
{
	if (argc < 2) {
		fprintf(stderr, "usage: hrfmon_fft wisdom|bench|verify ...\n");
		return 1;
	}
	if (!strcmp(argv[1], "wisdom"))
		return cmd_wisdom(argc - 1, argv + 1);
	if (!strcmp(argv[1], "bench"))
		return cmd_bench(argc - 1, argv + 1);
	if (!strcmp(argv[1], "verify"))
		return cmd_verify(argc - 1, argv + 1);
	fprintf(stderr, "unknown command\n");
	return 1;
}
