#!/bin/sh
# Rebuilds trois-canaux.aac, the synthetic 3.0 AAC read by webcodecs-aac-element.test.ts: a third of a
# second of tones, ADTS, encoded by FFmpeg's own encoder. The repository is public: no excerpt of a
# real film belongs in it.
#
#   sh tests/fixtures/aac/generate-trois-canaux.sh tests/fixtures/aac   # FFmpeg 8.0.1, 18/12/2026
#
# L 440 Hz, R 1 kHz, C 660 Hz. In the bitstream the centre is one element and the L/R pair another,
# which is what the test needs: a frame that carries one and not the other.
set -e
cd "${1:-.}"
ffmpeg -hide_banner -loglevel error -y -fflags +bitexact -flags:a +bitexact \
  -f lavfi -i "sine=f=440:r=48000:d=0.3,volume=0.5" -f lavfi -i "sine=f=1000:r=48000:d=0.3,volume=0.5" \
  -f lavfi -i "sine=f=660:r=48000:d=0.3,volume=0.5" \
  -filter_complex "[0][1][2]join=inputs=3:channel_layout=3.0" -c:a aac -b:a 96k -f adts trois-canaux.aac
