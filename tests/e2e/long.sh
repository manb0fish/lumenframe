# Unattended long runs, about three hours. bash tests/e2e/long.sh   (npm run build first; Git Bash on Windows)
cd "$(dirname "$0")/../.."
R=tests/results; mkdir -p $R; rm -f $R/long-*
run() { n=$1; shift; node tests/e2e/"$@" > $R/long-$n.log 2>&1; echo "exit $? $n" >> $R/long-exit.txt; }
run soak-hdr10-software soak.mjs hdr10 software 20 300 --ui
run soak-dv-software soak.mjs dv software 20 600 --ui
run soak-hdr10-hardware soak.mjs hdr10 hardware 15 300 --ui
run soak-sdr-native soak.mjs sdr native 15 600 --ui
run monkey-all monkey.mjs 45 21
run monkey-software monkey.mjs 15 22 software
run monkey-hardware monkey.mjs 10 23 hardware
echo done > $R/long-done.txt
