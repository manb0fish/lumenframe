# The whole regression, about 75 minutes on the test machine. bash tests/e2e/all.sh   (npm run build first; Git Bash on Windows)
# Every test's exit code goes to tests/results/all-exit.txt; any line other than "exit 0" needs a look at that test's log.
cd "$(dirname "$0")/../.."
R=tests/results; mkdir -p $R; rm -f $R/all-*
npx --no-install vitest run > $R/all-unit.log 2>&1; echo "exit $? unit" >> $R/all-exit.txt
for t in "dovi-rpu" "precision" "precision clip --hdr=mpv" "precision clip --hdr=screen:203,1000" "precision metadata --hdr=screen:160,460,0.06" "hdr-screen" "precision clip --deband" "deband" "lean" "external" "events" "unusual" "ui" "identity all" "native-seeks 25" "edge" "first-picture" "hidden" "switch-offer" "step" "zoom" "signs" "rotate" "view-ui" "tools" "calibrate" "resize-storm" "gpu-crash" "subtitles" "leaks 240 --headless --early=0.7 --every=10" "leaks 300 --headless --early=0.95 --every=20 --paths=software --net=0" "audio all all 12" "avsync 12" "avsync 8 delay"; do
  set -- $t; f=$1; shift; timeout 2400 node tests/e2e/$f.mjs "$@" >> $R/all-$f.log 2>&1; echo "exit $? $f $*" >> $R/all-exit.txt
done
for f in sync4k.mkv hdr10 dv sync1080.mp4; do timeout 900 node tests/e2e/scrub.mjs $f all 8 >> $R/all-scrub.log 2>&1; echo "exit $? scrub $f" >> $R/all-exit.txt; done
grep -v "^exit 0 " $R/all-exit.txt > /dev/null && BAD=1 && echo "SOME TESTS FAILED, see $R/all-exit.txt" || echo "ALL PASSED"
echo done > $R/all-done.txt
exit ${BAD:-0}
