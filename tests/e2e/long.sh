# Unattended long runs, about three hours. bash tests/e2e/long.sh   (npm run build first; Git Bash on Windows)
# Every run's exit code goes to tests/results/long-exit.txt; the script's own is 1 if any failed.
cd "$(dirname "$0")/../.." || exit 1
R=tests/results; mkdir -p $R; rm -f $R/long-*; BAD=0
run() { n=$1; shift; node tests/e2e/"$@" > $R/long-$n.log 2>&1; c=$?; echo "exit $c $n" >> $R/long-exit.txt; [ $c = 0 ] || BAD=1; }
run soak-hdr10-software soak.mjs hdr10 software 20 300 --ui
run soak-dv-software soak.mjs dv software 20 600 --ui
run soak-hdr10-hardware soak.mjs hdr10 hardware 15 300 --ui
run soak-sdr-native soak.mjs sdr native 15 600 --ui
run monkey-all monkey.mjs 45 21
run monkey-software monkey.mjs 15 22 software
run monkey-hardware monkey.mjs 10 23 hardware
echo done > $R/long-done.txt
exit $BAD
