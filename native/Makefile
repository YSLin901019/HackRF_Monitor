CC      ?= gcc
CFLAGS  ?= -O2 -Wall -Wextra -Wno-unused-parameter
HACKRF_CFLAGS := $(shell pkg-config --cflags libhackrf 2>/dev/null || echo -I/usr/local/include/libhackrf)
HACKRF_LIBS   := $(shell pkg-config --libs libhackrf 2>/dev/null || echo -L/usr/local/lib -lhackrf)
FFTW_LIBS     := $(shell pkg-config --libs fftw3f 2>/dev/null || echo -lfftw3f)

BIN = ../bin

all: $(BIN)/hrfmon_sweep $(BIN)/hrfmon_fft

$(BIN)/hrfmon_sweep: hrfmon_sweep.c fft_builtin.h
	@mkdir -p $(BIN)
	$(CC) $(CFLAGS) $(HACKRF_CFLAGS) -o $@ hrfmon_sweep.c $(HACKRF_LIBS) $(FFTW_LIBS) -lm -lpthread -Wl,-rpath,/usr/local/lib

$(BIN)/hrfmon_fft: hrfmon_fft.c fft_builtin.h
	@mkdir -p $(BIN)
	$(CC) $(CFLAGS) -o $@ hrfmon_fft.c $(FFTW_LIBS) -lm

clean:
	rm -f $(BIN)/hrfmon_sweep $(BIN)/hrfmon_fft

.PHONY: all clean
