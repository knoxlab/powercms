#!/bin/bash
set -euo pipefail
umask 077
test "$(uname -sm)" = "Linux x86_64"
uname -srmo
source /etc/os-release
echo "$PRETTY_NAME"
driver="$PWD/qa/check.cjs"
export PROOF="$RUNNER_TEMP/proof"
mkdir "$PROOF"
cd "$(mktemp -d)"
base=powercms-community-12.0.3
name=$base-linux-x86_64
for asset in "$name.tar.gz" "$base-SHA256SUMS.txt"; do
  curl -fsSL --retry 3 -O "https://github.com/knoxlab/powercms/releases/download/v12.0.3/$asset"
done
echo "6ae387fbbcb93fd493cb9af30062f8eb26016f6be50fe04e5ea669b1be917896  $name.tar.gz" | sha256sum -c -
sha256sum --ignore-missing -c "$base-SHA256SUMS.txt"
tar -xzf "$name.tar.gz"
cd "$name"
test -x start.sh && test -x runtime/bin/java
test ! -e data && test ! -e config/application.properties
./runtime/bin/java -version
stop() {
  if [[ -n ${pid:-} ]] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid"
    result=0
    wait "$pid" || result=$?
    pid=
    [[ $result = 0 || $result = 143 ]]
  fi
}
trap stop EXIT
for phase in first restart; do
  log="../$phase.log"
  ./start.sh >"$log" 2>&1 &
  pid=$!
  for i in {1..150}; do
    if curl -fs http://127.0.0.1:8080/actuator/health | grep -q '"UP"'; then break; fi
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 1
  done
  if ! kill -0 "$pid" 2>/dev/null || ! curl -fsS http://127.0.0.1:8080/actuator/health | grep -q '"UP"'; then
    grep -E 'Caused by:|Exception:|error while loading|Permission denied|not found|No such file' "$log" | tail -10 | sed -E 's/Pc9@[a-fA-F0-9]+/[redacted]/g' || true
    exit 1
  fi
  test "$(readlink /proc/$pid/exe)" = "$PWD/runtime/bin/java"
  echo "PASS $phase health UP, bundled Java PID $pid"
  test -s data/powercms.mv.db
  if [[ $phase = first ]]; then
    grep -E 'Successfully applied 160 migrations.*v197' "$log"
    sha256sum config/application.properties > ../config.sha
  else
    sha256sum -c ../config.sha
    grep -Ei 'up to date|current version of schema.*197' "$log"
    ! grep -q 'Successfully applied [1-9]' "$log" || exit 1
  fi
  node "$driver" "$phase" || {
    grep -E 'Caused by:|ERROR |WARN ' "$log" | tail -12 | cut -c1-230 | sed -E 's/Pc9@[a-fA-F0-9]+/[redacted]/g'
    exit 1
  }
  stop
  grep 'Shutdown completed' "$log" | tail -1
  echo "PASS $phase stopped"
done
