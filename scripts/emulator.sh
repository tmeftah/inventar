#!/usr/bin/env bash
# Open the phone app in an Android emulator.
#
#   scripts/emulator.sh            start the emulator if none is running, then open the app in Chrome
#   AVD=Small_Phone_API_29 ...     choose the virtual device (default: the first one listed)
#   CAMERA=webcam0 ...             back camera = the PC's webcam (default: the emulator's virtual scene)
#   PORT=3000 ...                  port of the dev server on this PC
#
# The emulator's localhost is forwarded to this PC with `adb reverse`, so Chrome opens the app at
# http://localhost:PORT. Browsers treat localhost as secure: the camera and the service worker
# (offline mode) work without any certificate. Run the server with `make dev-http` or `make dev-local-http`.
set -euo pipefail

port="${PORT:-${DEV_PORT:-3000}}"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
emulator="$sdk/emulator/emulator"
# The SDK's adb, so it doesn't fight with an older system adb over the adb server.
adb="$sdk/platform-tools/adb"
[ -x "$adb" ] || adb="$(command -v adb || true)"

die() { echo "Error: $*" >&2; exit 1; }

[ -x "$emulator" ] || die "Android emulator not found in $sdk (set ANDROID_HOME, or install it with Android Studio's SDK Manager)."
[ -n "$adb" ] || die "adb not found (install 'Android SDK Platform-Tools')."

serial="$("$adb" devices | awk '/^emulator-[0-9]+[[:space:]]+device$/ {print $1; exit}')"

if [ -z "$serial" ]; then
  if [ ! -w /dev/kvm ]; then
    if [ ! -e /dev/kvm ]; then
      die "/dev/kvm is missing: the emulator needs hardware virtualization.
  Enable Intel VT-x (or AMD SVM) in the BIOS/UEFI setup, then reboot. Check with: grep -cE 'vmx|svm' /proc/cpuinfo (must be > 0)."
    fi
    die "/dev/kvm is not writable: run 'sudo usermod -aG kvm \$USER', then log out and back in."
  fi

  avd="${AVD:-$("$emulator" -list-avds 2>/dev/null | grep -v '^INFO' | head -n1)}"
  [ -n "$avd" ] || die "No virtual device found. Create one in Android Studio: Device Manager → Create device (Android 12 / API 31 or newer)."

  args=(-avd "$avd" -netdelay none -netspeed full)
  [ -n "${CAMERA:-}" ] && args+=(-camera-back "$CAMERA")
  log="${TMPDIR:-/tmp}/inventar-emulator.log"
  echo "Starting emulator '$avd' (log: $log)…"
  nohup "$emulator" "${args[@]}" >"$log" 2>&1 &
  emu_pid=$!

  "$adb" start-server >/dev/null
  for _ in $(seq 1 120); do
    serial="$("$adb" devices | awk '/^emulator-[0-9]+[[:space:]]+device$/ {print $1; exit}')"
    [ -n "$serial" ] && break
    kill -0 "$emu_pid" 2>/dev/null || die "the emulator exited. Last lines of $log:
$(tail -n 15 "$log")"
    sleep 1
  done
  [ -n "$serial" ] || die "the emulator did not show up in 'adb devices' after 2 minutes (see $log)."
fi

echo "Waiting for $serial to finish booting…"
for _ in $(seq 1 300); do
  [ "$("$adb" -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && break
  sleep 1
done
[ "$("$adb" -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] || die "$serial did not finish booting."

"$adb" -s "$serial" reverse "tcp:$port" "tcp:$port" >/dev/null

url="http://localhost:$port/"
if curl -fsS -o /dev/null --max-time 3 "$url" 2>/dev/null; then
  :
elif curl -ksS -o /dev/null --max-time 3 "https://localhost:$port/" 2>/dev/null; then
  url="https://localhost:$port/"
  echo "Note: the server runs on HTTPS. The emulator does not trust the dev certificate, so tap"
  echo "      'Advanced → Proceed' and expect no offline mode. Use 'make dev-http' / 'make dev-local-http' instead."
else
  echo "Note: nothing answers on port $port yet. Start the server with 'make dev-http' or 'make dev-local-http'."
fi

"$adb" -s "$serial" shell am start -a android.intent.action.VIEW -d "$url" com.android.chrome >/dev/null
echo "Opened $url in Chrome on $serial (admin on this PC: http://localhost:$port/admin)."
