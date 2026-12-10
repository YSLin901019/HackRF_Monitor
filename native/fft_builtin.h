/*
 * fft_builtin.h - 不依賴 FFTW 的簡易 FFT 實作 (single header)
 *
 *  - 混合基數 (mixed-radix) Cooley-Tukey：基數 4 / 2 特化，其餘質因數用通用蝶形
 *  - 若最大質因數 > BFFT_MAX_RADIX，改用 Bluestein (chirp-z) 轉成 2 的冪次 FFT
 *
 * 介面與 fftwf_complex (float[2]) 記憶體配置相容。
 * 用途：在「不使用 FFTW」的情境下，提供一個可比較的 FFT 引擎。
 */
#ifndef FFT_BUILTIN_H
#define FFT_BUILTIN_H

#include <math.h>
#include <stdlib.h>
#include <string.h>

#ifndef M_PI
	#define M_PI 3.14159265358979323846
#endif

#define BFFT_MAX_RADIX  31
#define BFFT_MAX_FACTOR 64

typedef struct {
	float r, i;
} bcpx;

typedef struct bfft {
	int n;
	int bluestein;
	int factors[2 * BFFT_MAX_FACTOR];
	bcpx* tw;
	bcpx* scratch;
	/* Bluestein */
	int m;
	bcpx* chirp;  /* w_k = exp(-i*pi*k^2/n), k < n */
	bcpx* bspec;  /* FFT of conj chirp sequence (size m) */
	bcpx* work_a; /* size m */
	bcpx* work_b; /* size m */
	struct bfft* sub;
} bfft;

static inline bcpx bc_mul(bcpx a, bcpx b)
{
	bcpx c;
	c.r = a.r * b.r - a.i * b.i;
	c.i = a.r * b.i + a.i * b.r;
	return c;
}

static int bfft_largest_prime(int n)
{
	int p = 2, largest = 1;
	while (n > 1) {
		while (n % p == 0) {
			largest = p;
			n /= p;
		}
		p = (p == 2) ? 3 : p + 2;
		if ((long) p * p > n && n > 1) {
			largest = n > largest ? n : largest;
			break;
		}
	}
	return largest;
}

static void bfft_factor(int n, int* facbuf)
{
	int p = 4;
	double floor_sqrt = floor(sqrt((double) n));
	do {
		while (n % p) {
			switch (p) {
			case 4:
				p = 2;
				break;
			case 2:
				p = 3;
				break;
			default:
				p += 2;
				break;
			}
			if (p > floor_sqrt)
				p = n;
		}
		n /= p;
		*facbuf++ = p;
		*facbuf++ = n;
	} while (n > 1);
}

static void bf2(bcpx* Fout, size_t fstride, const bfft* st, int m)
{
	bcpx* Fout2 = Fout + m;
	const bcpx* tw1 = st->tw;
	do {
		bcpx t = bc_mul(*Fout2, *tw1);
		tw1 += fstride;
		Fout2->r = Fout->r - t.r;
		Fout2->i = Fout->i - t.i;
		Fout->r += t.r;
		Fout->i += t.i;
		++Fout2;
		++Fout;
	} while (--m);
}

static void bf4(bcpx* Fout, size_t fstride, const bfft* st, size_t m)
{
	const bcpx *tw1, *tw2, *tw3;
	bcpx s0, s1, s2, s3, s4, s5;
	size_t k = m;
	const size_t m2 = 2 * m, m3 = 3 * m;
	tw3 = tw2 = tw1 = st->tw;
	do {
		s0 = bc_mul(Fout[m], *tw1);
		s1 = bc_mul(Fout[m2], *tw2);
		s2 = bc_mul(Fout[m3], *tw3);
		s5.r = Fout->r - s1.r;
		s5.i = Fout->i - s1.i;
		Fout->r += s1.r;
		Fout->i += s1.i;
		s3.r = s0.r + s2.r;
		s3.i = s0.i + s2.i;
		s4.r = s0.r - s2.r;
		s4.i = s0.i - s2.i;
		Fout[m2].r = Fout->r - s3.r;
		Fout[m2].i = Fout->i - s3.i;
		tw1 += fstride;
		tw2 += fstride * 2;
		tw3 += fstride * 3;
		Fout->r += s3.r;
		Fout->i += s3.i;
		Fout[m].r = s5.r + s4.i;
		Fout[m].i = s5.i - s4.r;
		Fout[m3].r = s5.r - s4.i;
		Fout[m3].i = s5.i + s4.r;
		++Fout;
	} while (--k);
}

static void bf_generic(bcpx* Fout, size_t fstride, const bfft* st, int m, int p)
{
	int u, k, q1, q;
	const bcpx* tw = st->tw;
	bcpx* scratch = st->scratch;
	int Norig = st->n;
	for (u = 0; u < m; ++u) {
		k = u;
		for (q1 = 0; q1 < p; ++q1) {
			scratch[q1] = Fout[k];
			k += m;
		}
		k = u;
		for (q1 = 0; q1 < p; ++q1) {
			int twidx = 0;
			bcpx acc = scratch[0];
			for (q = 1; q < p; ++q) {
				twidx += (int) fstride * k;
				if (twidx >= Norig)
					twidx %= Norig;
				bcpx t = bc_mul(scratch[q], tw[twidx]);
				acc.r += t.r;
				acc.i += t.i;
			}
			Fout[k] = acc;
			k += m;
		}
	}
}

static void bfft_work(bcpx* Fout, const bcpx* f, size_t fstride, const int* factors, const bfft* st)
{
	bcpx* Fout_beg = Fout;
	const int p = *factors++;
	const int m = *factors++;
	const bcpx* Fout_end = Fout + p * m;

	if (m == 1) {
		do {
			*Fout = *f;
			f += fstride;
		} while (++Fout != Fout_end);
	} else {
		do {
			bfft_work(Fout, f, fstride * p, factors, st);
			f += fstride;
		} while ((Fout += m) != Fout_end);
	}
	Fout = Fout_beg;
	switch (p) {
	case 2:
		bf2(Fout, fstride, st, m);
		break;
	case 4:
		bf4(Fout, fstride, st, m);
		break;
	default:
		bf_generic(Fout, fstride, st, m, p);
		break;
	}
}

static bfft* bfft_alloc_mixed(int n)
{
	bfft* st = (bfft*) calloc(1, sizeof(bfft));
	int i;
	st->n = n;
	st->tw = (bcpx*) malloc(sizeof(bcpx) * n);
	st->scratch = (bcpx*) malloc(sizeof(bcpx) * (n < 64 ? 64 : n));
	for (i = 0; i < n; i++) {
		double ph = -2.0 * M_PI * i / n;
		st->tw[i].r = (float) cos(ph);
		st->tw[i].i = (float) sin(ph);
	}
	bfft_factor(n, st->factors);
	return st;
}

static void bfft_exec(const bfft* st, const void* in_v, void* out_v);

static bfft* bfft_alloc(int n)
{
	if (n < 1)
		return NULL;
	if (bfft_largest_prime(n) <= BFFT_MAX_RADIX)
		return bfft_alloc_mixed(n);

	/* Bluestein */
	bfft* st = (bfft*) calloc(1, sizeof(bfft));
	int m = 1, k;
	st->n = n;
	st->bluestein = 1;
	while (m < 2 * n - 1)
		m <<= 1;
	st->m = m;
	st->chirp = (bcpx*) malloc(sizeof(bcpx) * n);
	st->bspec = (bcpx*) calloc(m, sizeof(bcpx));
	st->work_a = (bcpx*) calloc(m, sizeof(bcpx));
	st->work_b = (bcpx*) calloc(m, sizeof(bcpx));
	st->sub = bfft_alloc_mixed(m);
	for (k = 0; k < n; k++) {
		long long kk = ((long long) k * k) % (2LL * n);
		double ph = -M_PI * (double) kk / n;
		st->chirp[k].r = (float) cos(ph);
		st->chirp[k].i = (float) sin(ph);
	}
	/* b_k = conj(w_k), b_{m-k} = conj(w_k) */
	st->work_b[0].r = st->chirp[0].r;
	st->work_b[0].i = -st->chirp[0].i;
	for (k = 1; k < n; k++) {
		bcpx c = {st->chirp[k].r, -st->chirp[k].i};
		st->work_b[k] = c;
		st->work_b[m - k] = c;
	}
	bfft_exec(st->sub, st->work_b, st->bspec);
	return st;
}

static void bfft_exec(const bfft* st, const void* in_v, void* out_v)
{
	const bcpx* in = (const bcpx*) in_v;
	bcpx* out = (bcpx*) out_v;
	if (!st->bluestein) {
		if (in == out) {
			/* 需要 out-of-place */
			memcpy(st->scratch, in, sizeof(bcpx) * st->n);
			bfft_work(out, st->scratch, 1, st->factors, st);
		} else {
			bfft_work(out, in, 1, st->factors, st);
		}
		return;
	}
	{
		int n = st->n, m = st->m, k;
		bcpx* a = st->work_a;
		bcpx* b = st->work_b;
		float inv = 1.0f / (float) m;
		for (k = 0; k < n; k++)
			a[k] = bc_mul(in[k], st->chirp[k]);
		memset(a + n, 0, sizeof(bcpx) * (m - n));
		bfft_exec(st->sub, a, b);
		/* 乘上 B 後做 IFFT：ifft(y) = conj(fft(conj(y))) / m */
		for (k = 0; k < m; k++) {
			bcpx t = bc_mul(b[k], st->bspec[k]);
			b[k].r = t.r;
			b[k].i = -t.i;
		}
		bfft_exec(st->sub, b, a);
		for (k = 0; k < n; k++) {
			bcpx t = {a[k].r * inv, -a[k].i * inv};
			out[k] = bc_mul(t, st->chirp[k]);
		}
	}
}

static void bfft_free(bfft* st)
{
	if (!st)
		return;
	free(st->tw);
	free(st->scratch);
	free(st->chirp);
	free(st->bspec);
	free(st->work_a);
	free(st->work_b);
	if (st->sub)
		bfft_free(st->sub);
	free(st);
}

static const char* bfft_describe(const bfft* st)
{
	return st->bluestein ? "bluestein" : "mixed-radix";
}

#endif
