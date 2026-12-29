#!/usr/bin/env bash
# Run only in a disposable Linux session with Xvfb or a dummy-only Xorg.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
cleanup(){
  if [[ -n ${app:-} ]]; then kill "$app" 2>/dev/null || true; fi
  if [[ -n ${xserver:-} ]]; then kill "$xserver" 2>/dev/null || true; fi
  wait || true
  rm -rf "$dir"
}
trap cleanup EXIT
unset DBUS_SESSION_BUS_ADDRESS WAYLAND_DISPLAY XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME
export HOME="$dir" XAUTHORITY="$dir/auth" DISPLAY=":$((200+RANDOM%4000))" GDK_BACKEND=x11
export CREWBOT_TEST_DOCUMENT="$dir/daily-report.txt"
touch "$XAUTHORITY" "$CREWBOT_TEST_DOCUMENT"
if [[ ${1:-} == --model || ${1:-} == --entry ]]; then
  printf '\nInvoice %d\n' "$((10000+RANDOM))" > "$CREWBOT_TEST_DOCUMENT"
fi
xauth -q -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"
if command -v Xvfb >/dev/null; then
  Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -auth "$XAUTHORITY" >"$dir/xlog" 2>&1 &
elif grep -Eqi '^[[:space:]]*Driver[[:space:]]+"dummy"' /etc/X11/xorg.conf; then
  Xorg "$DISPLAY" -noreset -nolisten tcp -auth "$XAUTHORITY" -logfile "$dir/Xorg.log" >"$dir/xlog" 2>&1 &
else
  echo '需要 Xvfb 或独立的 Xorg dummy 测试环境。' >&2
  exit 1
fi
xserver=$!
for ((i=0;i<100;i++)); do
  kill -0 "$xserver"
  if xwininfo -root >/dev/null 2>&1; then break; fi
  sleep 0.1
done
xwininfo -root >/dev/null
mousepad --disable-server "$CREWBOT_TEST_DOCUMENT" >"$dir/mousepad.log" 2>&1 &
app=$!
for ((i=0;i<100;i++)); do
  kill -0 "$app"
  window=$(xwininfo -root -tree | awk '/daily-report.txt/ && /[Mm]ousepad/ {print $1}')
  if [[ $window =~ ^0x[0-9a-fA-F]+$ ]]; then break; fi
  sleep 0.1
done
[[ $window =~ ^0x[0-9a-fA-F]+$ ]]
export CREWBOT_X11_WINDOW="$window"
sleep 0.5
status=0
if [[ ${1:-} == --model || ${1:-} == --entry ]]; then
  mode=--desktop
  if [[ $1 == --entry ]]; then mode=--entry; fi
  node scripts/model-operations.mjs "$mode" || status=$?
else
  node scripts/desktop-acceptance.mjs --mousepad || status=$?
fi
if [[ -n ${CREWBOT_DESKTOP_CAPTURE:-} ]]; then
  import -window "$window" "$CREWBOT_DESKTOP_CAPTURE"
fi
exit "$status"
