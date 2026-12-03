#!/bin/bash
# Calibration clips for hwfit.py: random codes over the legal range (a different hash of the position per plane), tagged
# in the stream and the frames, one per codec, bit depth, matrix and range the hardware path meets. bash calclips.sh OUTDIR
# Then per clip: WP_FILM_DIR=OUTDIR node dvhw.mjs NAME.mkv 0 OUT/NAME; python hwfit.py OUT/NAME
FF=${WP_FFMPEG:-${WP_TOOLCHAIN:-$HOME/mpv-build}/msys64/ucrt64/bin/ffmpeg.exe}; O=$1; mkdir -p $O
src() { # bits range matrix -> lavfi source with random planes, frames tagged
  local b=$1 r=$2 mx=$3 m; m=$(( (1 << b) - 1 ))
  local sp; case $mx in bt709) sp="color_primaries=bt709:color_trc=bt709:colorspace=bt709";; bt2020) sp="color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc";; bt601) sp="color_primaries=smpte170m:color_trc=smpte170m:colorspace=smpte170m";; esac
  # a different hash of the position per plane (geq's random() repeats its sequence in each plane: U came out equal to V)
  local h0="mod(abs(sin(X*12.9898+Y*78.233))*43758.5453\,1)" h1="mod(abs(sin(X*39.3468+Y*11.1351))*24634.6345\,1)" h2="mod(abs(sin(X*73.1563+Y*52.2351))*91735.2364\,1)"
  if [ $r = tv ]; then ly="$(( 16 << (b-8) ))+$h0*$(( 219 << (b-8) ))"; lc="$(( 16 << (b-8) ))+$h1*$(( 224 << (b-8) ))"; lv="$(( 16 << (b-8) ))+$h2*$(( 224 << (b-8) ))"
  else ly="$h0*$m"; lc="$h1*$m"; lv="$h2*$m"; fi
  local fmt=yuv420p; [ $b = 10 ] && fmt=yuv420p10le
  echo "nullsrc=s=1280x720:r=24:d=1,format=$fmt,geq=lum='$ly':cb='$lc':cr='$lv',setparams=range=$r:$sp"
}
tags() { # matrix range -> ffmpeg color tags
  case $1 in bt709) echo "-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range $2";;
             bt2020) echo "-colorspace bt2020nc -color_primaries bt2020 -color_trc smpte2084 -color_range $2";;
             bt601) echo "-colorspace smpte170m -color_primaries smpte170m -color_trc smpte170m -color_range $2";; esac
}
mk() { # name codec bits matrix range
  local n=$1 c=$2 b=$3 mx=$4 r=$5 enc
  case $c in
    hevc) local vp; case $mx in bt709) vp="colorprim=bt709:transfer=bt709:colormatrix=bt709";; bt2020) vp="colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc";; bt601) vp="colorprim=smpte170m:transfer=smpte170m:colormatrix=smpte170m";; esac
      local rg=limited; [ $r = pc ] && rg=full
      enc="-c:v libx265 -x265-params lossless=1:log-level=error:$vp:range=$rg"; [ $b = 10 ] && enc="$enc -pix_fmt yuv420p10le" || enc="$enc -pix_fmt yuv420p";;
    h264) enc="-c:v libx264 -crf 12 -pix_fmt yuv420p";;
    vp9) enc="-c:v libvpx-vp9 -lossless 1 -pix_fmt yuv420p10le";;
    av1) enc="-c:v libaom-av1 -aom-params lossless=1 -cpu-used 8 -pix_fmt yuv420p10le";;
  esac
  $FF -v error -y -f lavfi -i "$(src $b $r $mx)" $enc $(tags $mx $r) $O/$n.mkv && echo "$n $($(dirname $FF)/ffprobe.exe -v error -select_streams v:0 -show_entries stream=color_range,color_space,color_primaries,color_transfer -of csv=p=0 $O/$n.mkv)"
}
mk hevc10-709-tv hevc 10 bt709 tv;  mk hevc10-709-pc hevc 10 bt709 pc
mk hevc10-2020-tv hevc 10 bt2020 tv; mk hevc10-2020-pc hevc 10 bt2020 pc
mk hevc10-601-tv hevc 10 bt601 tv;  mk hevc8-709-tv hevc 8 bt709 tv
mk h264-709-tv h264 8 bt709 tv;     mk h264-601-tv h264 8 bt601 tv;  mk h264-2020-tv h264 8 bt2020 tv
mk vp9-2020-tv vp9 10 bt2020 tv;    mk vp9-709-tv vp9 10 bt709 tv
mk av1-2020-tv av1 10 bt2020 tv;    mk av1-709-tv av1 10 bt709 tv
