#!/bin/sh
# Synthetic video and audio only. Requires ffmpeg (libx264, libx265) and ffprobe.
set -eu
cd "$(dirname "$0")"

make_fixture() {
  file=$1
  shift
  ffmpeg -hide_banner -loglevel error -y -filter_threads 1 -filter_complex_threads 1 \
    -f lavfi -i testsrc2=size=64x48:rate=12:duration=6 \
    -f lavfi -i sine=frequency=440:sample_rate=48000:duration=6 \
    -f lavfi -i sine=frequency=660:sample_rate=48000:duration=6 \
    -map 0:v -map 1:a -map 2:a -threads:v 1 -threads:a 1 \
    -c:a:0 aac -b:a:0 24k -c:a:1 ac3 -b:a:1 32k \
    -metadata:s:a:0 language=eng -metadata:s:a:1 language=fra "$@" "$file"
}

make_fixture avc-sidx.mp4 -c:v libx264 -preset ultrafast \
  -x264-params keyint=12:min-keyint=12:scenecut=0:bframes=2 \
  -movflags frag_keyframe+delay_moov+default_base_moof+global_sidx+skip_trailer
make_fixture hevc-tfra.mov -c:v libx265 -preset ultrafast -tag:v hvc1 \
  -x265-params keyint=12:min-keyint=12:scenecut=0:bframes=2:open-gop=0:pools=none:frame-threads=1:log-level=error \
  -movflags frag_keyframe+delay_moov+separate_moof
make_fixture avc-no-index.mp4 -c:v libx264 -preset ultrafast \
  -x264-params keyint=12:min-keyint=12:scenecut=0:bframes=2 \
  -movflags frag_keyframe+delay_moov+omit_tfhd_offset+skip_trailer

# Each file below failed, or was read wrongly, before the matching test in webcodecs-fmp4File.test.ts.
make_short() {
  file=$1
  shift
  ffmpeg -hide_banner -loglevel error -y -filter_threads 1 -filter_complex_threads 1 \
    -f lavfi -i testsrc2=size=64x48:rate=12:duration=4 \
    -f lavfi -i sine=frequency=440:sample_rate=8000:duration=4 \
    -threads:v 1 -threads:a 1 -c:v libx264 -preset ultrafast "$@" "$file"
}
one_second=keyint=12:min-keyint=12:scenecut=0:bframes=2
# PCM in fragments.
make_short pcm.mov -map 0:v -map 1:a -x264-params $one_second -c:a pcm_s16le \
  -movflags frag_keyframe+delay_moov+default_base_moof
# The first half second is in the moov, whose duration covers nothing else, and there is no index. Eight fragments in all:
# more than an opening reads.
make_short prefix-no-index.mp4 -map 0:v -map 1:a -x264-params keyint=6:min-keyint=6:scenecut=0:bframes=2 -c:a aac -b:a 16k \
  -movflags frag_keyframe+skip_trailer
# Seven tracks, one per moof: more than a fixed window of four fragments holds.
make_short many-tracks.mp4 -map 0:v -map 1:a -map 1:a -map 1:a -map 1:a -map 1:a -map 1:a \
  -x264-params $one_second -c:a aac -b:a 8k -movflags frag_keyframe+delay_moov+separate_moof
# FFmpeg lists every fragment in mfra, whether or not it holds a keyframe.
make_short short-fragments.mp4 -map 0:v -map 1:a -x264-params keyint=24:min-keyint=24:scenecut=0:bframes=2 \
  -c:a aac -b:a 16k -frag_duration 400000 -movflags delay_moov
# The sidx starts at zero while the first picture is at 100 seconds.
make_short late-start.mp4 -map 0:v -map 1:a -x264-params $one_second -c:a aac -b:a 16k -output_ts_offset 100 \
  -movflags frag_keyframe+delay_moov+default_base_moof+global_sidx+skip_trailer
# Common encryption, with a throwaway key.
make_short encrypted.mp4 -map 0:v -map 1:a -x264-params $one_second -c:a aac -b:a 16k \
  -encryption_scheme cenc-aes-ctr -encryption_key 00112233445566778899aabbccddeeff \
  -encryption_kid 0123456789abcdef0123456789abcdef -movflags frag_keyframe+delay_moov+default_base_moof

# Only complete packets from the shortened file are usable by the reader.
size=$(wc -c < avc-no-index.mp4)
head -c "$((size - 900))" avc-no-index.mp4 > avc-truncated.mp4

for file in avc-sidx.mp4 hevc-tfra.mov avc-no-index.mp4 avc-truncated.mp4 \
  pcm.mov prefix-no-index.mp4 many-tracks.mp4 short-fragments.mp4 late-start.mp4; do
  ffprobe -v error -show_entries packet=stream_index,pts,dts,duration,size,pos,flags -of csv=p=0 \
    "$file" > "${file%.*}.packets.csv"
done
