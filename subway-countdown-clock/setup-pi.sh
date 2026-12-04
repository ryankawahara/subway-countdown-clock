#!/bin/bash
# Sets up a Raspberry Pi (Zero 2 W, Raspberry Pi OS with the default Wayland
# desktop) to show the subway clock from Cloudflare in the surf browser.
# Nothing runs on the Pi but surf: no Node, no local server.
#
#   curl -fsSL https://raw.githubusercontent.com/ryankawahara/subway-countdown-clock/cloudflare/subway-countdown-clock/setup-pi.sh | bash
#
# Safe to run again. What it does:
#   1. stops the old local version (pm2 / node server.js / surf on localhost:3000)
#      and turns off whatever started it at login (backups are kept)
#   2. installs surf if missing
#   3. gives this clock a permanent device id and installs the `subway-clock`
#      command (start / stop / restart), which keeps surf running
#   4. starts the clock at login
#   5. keeps the Pi from freezing or sleeping: compressed swap in RAM (zram),
#      hardware watchdog, a nightly 4 AM restart, no screen blanking, no Wi-Fi
#      power saving, and logs kept across restarts so a freeze leaves evidence
set -u

CLOCK_SITE="https://subway-countdown-clock.ryryk1.workers.dev"
CONF="$HOME/.config/subway-clock"
BIN="$HOME/.local/bin"
STAMP="$(date +%Y%m%d-%H%M%S)"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

# ---------------------------------------------------------------------------
say "1/5  Stopping the old local version"

if command -v pm2 >/dev/null 2>&1; then
  pm2 delete subway-clock >/dev/null 2>&1 && echo "  removed pm2 app subway-clock"
  pm2 save --force >/dev/null 2>&1
fi
pkill -f "node.*server\.js" && echo "  stopped node server.js"
pkill -f "next start" && echo "  stopped next start"
pkill -f "next dev" && echo "  stopped next dev"
pkill -x surf && echo "  closed surf"

# Anything that starts the old version at login: disable it, keep a backup.
for f in "$HOME"/.config/autostart/*.desktop; do
  [ -f "$f" ] || continue
  if grep -qE "localhost:3000|127\.0\.0\.1:3000|server\.js" "$f"; then
    mv "$f" "$f.disabled-$STAMP" && echo "  disabled autostart entry $(basename "$f")"
  fi
done
for f in "$HOME/.config/labwc/autostart" "$HOME/.config/wayfire.ini" \
         "$HOME/.config/lxsession/LXDE-pi/autostart" "$HOME/.bashrc" "$HOME/.profile"; do
  [ -f "$f" ] || continue
  if grep -qE "localhost:3000|127\.0\.0\.1:3000|server\.js|npm (run )?start|npm run dev" "$f"; then
    cp "$f" "$f.bak-$STAMP"
    sed -i -E '/localhost:3000|127\.0\.0\.1:3000|server\.js|npm (run )?start|npm run dev/ s/^([^#])/# (old subway clock) \1/' "$f"
    echo "  commented out old clock lines in $f (backup: $f.bak-$STAMP)"
  fi
done
if crontab -l 2>/dev/null | grep -qE "localhost:3000|server\.js|npm (run )?start"; then
  crontab -l > "$CONF.crontab.bak-$STAMP" 2>/dev/null || true
  crontab -l | sed -E '/localhost:3000|server\.js|npm (run )?start/ s/^([^#])/# (old subway clock) \1/' | crontab -
  echo "  commented out old clock lines in your crontab"
fi

# ---------------------------------------------------------------------------
say "2/5  Checking for surf"
if ! command -v surf >/dev/null 2>&1; then
  sudo apt-get update && sudo apt-get install -y surf
else
  echo "  surf is installed"
fi

# ---------------------------------------------------------------------------
say "3/5  Installing the subway-clock command"
mkdir -p "$CONF" "$BIN"
if [ ! -s "$CONF/device-id" ]; then
  # Same format the clock page makes: 18 random bytes, URL-safe base64.
  head -c 18 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' > "$CONF/device-id"
  echo "  new device id saved in $CONF/device-id"
else
  echo "  keeping device id from $CONF/device-id"
fi
[ -s "$CONF/site" ] || echo "$CLOCK_SITE" > "$CONF/site"

# Screen rotation: wlr-randr settings don't survive a reboot, so the launcher
# re-applies "<output> <transform>" from this file every time it starts.
# Taken from a desktop shortcut that runs wlr-randr, if there is one.
if [ ! -s "$CONF/rotate" ]; then
  rot="$(grep -hoE "wlr-randr --output [^ ]+ --transform [0-9a-z-]+" "$HOME"/Desktop/*.desktop 2>/dev/null | head -1)"
  if [ -n "$rot" ]; then
    echo "$rot" | awk '{print $3, $5}' > "$CONF/rotate"
    echo "  screen rotation $(cat "$CONF/rotate") (from your desktop shortcut) saved in $CONF/rotate"
  else
    echo "  no rotation found; to set one: echo \"HDMI-A-1 270\" > $CONF/rotate"
  fi
fi

cat > "$BIN/subway-clock" <<'EOF'
#!/bin/sh
# subway-clock          start (or restart) the clock in surf
# subway-clock stop     close it
# subway-clock url      print the clock's address
# surf is restarted automatically if it crashes. Settings: ~/.config/subway-clock/
#   device-id  this clock's id    site  the clock's web address
#   rotate     optional "<output> <transform>", e.g. "HDMI-A-1 270"
CONF="$HOME/.config/subway-clock"
URL="$(cat "$CONF/site")/?device=$(cat "$CONF/device-id")"

# Reach the Pi's desktop even from an SSH session.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-0}"
export DISPLAY="${DISPLAY:-:0}"
export GDK_BACKEND=x11 # surf needs X11 (Xwayland)

stop() {
  pkill -f "subway-clock keep-running" 2>/dev/null
  pkill -x surf 2>/dev/null
}

case "${1:-start}" in
  url) echo "$URL" ;;
  stop) stop; echo "Clock stopped." ;;
  keep-running)
    while true; do
      # After a reboot Wi-Fi can take a while: wait until the site answers, or
      # surf would sit on an error page. (Once loaded, the page rides out
      # outages itself and keeps showing the last trains.)
      i=0
      while [ $i -lt 60 ] && ! curl -fsS -o /dev/null --max-time 5 "$(cat "$CONF/site")/"; do
        i=$((i + 1))
        sleep 5
      done
      surf -F -K "$URL"
      sleep 5
    done ;;
  start|restart)
    stop
    if [ -s "$CONF/rotate" ] && command -v wlr-randr >/dev/null 2>&1; then
      set -- $(cat "$CONF/rotate")
      wlr-randr --output "$1" --transform "$2" || echo "Couldn't rotate the screen (check $CONF/rotate)"
    fi
    nohup "$0" keep-running >/dev/null 2>&1 &
    echo "Clock started: $URL" ;;
  *) echo "usage: subway-clock [start|stop|restart|url]"; exit 1 ;;
esac
EOF
chmod +x "$BIN/subway-clock"
echo "  installed $BIN/subway-clock"
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"
     echo "  added ~/.local/bin to PATH in ~/.bashrc (open a new terminal to use it)" ;;
esac

# ---------------------------------------------------------------------------
say "4/5  Starting the clock at login"
mkdir -p "$HOME/.config/autostart"
cat > "$HOME/.config/autostart/subway-clock.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Subway Clock
Exec=$BIN/subway-clock start
X-GNOME-Autostart-enabled=true
EOF
echo "  added ~/.config/autostart/subway-clock.desktop"

# ---------------------------------------------------------------------------
say "5/5  Keeping the Pi awake and from freezing (needs sudo)"

# Compressed swap in RAM: degrades gently instead of grinding on the SD card.
if ! dpkg -s zram-tools >/dev/null 2>&1; then
  sudo apt-get install -y zram-tools
fi
printf 'ALGO=zstd\nPERCENT=50\nPRIORITY=100\n' | sudo tee /etc/default/zramswap >/dev/null
sudo systemctl restart zramswap && echo "  zram swap on"

# Hardware watchdog: reboot if the system hangs.
sudo mkdir -p /etc/systemd/system.conf.d
printf '[Manager]\nRuntimeWatchdogSec=15\n' | sudo tee /etc/systemd/system.conf.d/watchdog.conf >/dev/null
echo "  watchdog on (after the next reboot)"

# Nightly restart at 4 AM.
if ! sudo crontab -l 2>/dev/null | grep -q "/sbin/reboot"; then
  (sudo crontab -l 2>/dev/null; echo "0 4 * * * /sbin/reboot") | sudo crontab -
fi
echo "  nightly restart at 4 AM"

# Keep logs across restarts.
sudo mkdir -p /var/log/journal && sudo systemctl restart systemd-journald
echo "  logs kept across restarts"

# No screen blanking (raspi-config: 1 = off).
if command -v raspi-config >/dev/null 2>&1; then
  sudo raspi-config nonint do_blanking 1 && echo "  screen blanking off"
fi

# No Wi-Fi power saving (2 = disabled).
if [ -d /etc/NetworkManager/conf.d ]; then
  printf '[connection]\nwifi.powersave = 2\n' | sudo tee /etc/NetworkManager/conf.d/wifi-powersave-off.conf >/dev/null
  echo "  Wi-Fi power saving off"
fi

# ---------------------------------------------------------------------------
say "Done. Starting the clock now."
"$BIN/subway-clock" start
cat <<EOF

The screen will show a 4-letter code. On your phone, scan the QR code or go to
  $CLOCK_SITE/setup
and enter it, then pick your stations.

  subway-clock            start / restart the clock
  subway-clock stop       close it
  subway-clock url        show its address

Reboot once (sudo reboot) to turn on the watchdog and check it starts by itself.
EOF
