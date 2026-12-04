# Raspberry Pi setup

The clock runs on Cloudflare. The Pi only shows it in the surf browser: no
Node, no local server. That leaves the Pi Zero 2 W's 512 MB for the browser.

Tested target: Raspberry Pi Zero 2 W, Raspberry Pi OS (Bookworm or later, the
default Wayland desktop), 480×800 touchscreen.

## Install

Over SSH or in a terminal on the Pi:

```bash
curl -fsSL https://raw.githubusercontent.com/ryankawahara/subway-countdown-clock/cloudflare/subway-countdown-clock/setup-pi.sh | bash
```

It asks for your password once (for `sudo`). When it finishes, the screen shows
a 4-letter code. On your phone, scan the QR code or open
`https://subway-countdown-clock.ryryk1.workers.dev/setup`, enter the code and
pick your stations. Then reboot once (`sudo reboot`) so the watchdog turns on
and you can see the clock start by itself.

The script is safe to run again. It:

1. **Stops the old local version.** It removes the pm2 app `subway-clock`,
   stops `node server.js` / `next start`, closes surf, and comments out lines
   that started the old version at login (in `~/.config/labwc/autostart`,
   `~/.config/autostart/`, `~/.bashrc`, your crontab and similar). Backups end
   in `.bak-<date>`.
2. **Installs surf** if it's missing.
3. **Gives this clock a permanent id** (`~/.config/subway-clock/device-id`) and
   installs the `subway-clock` command.
4. **Starts the clock at login** (`~/.config/autostart/subway-clock.desktop`).
5. **Keeps the Pi from freezing or sleeping:**
   - compressed swap in RAM (zram) instead of grinding on the SD card
   - the hardware watchdog, which reboots the Pi if it hangs
   - a restart every night at 4 AM
   - screen blanking and Wi-Fi power saving off
   - logs kept across restarts, so `journalctl -b -1` shows what happened
     before a freeze

## Everyday commands

```bash
subway-clock            # start or restart the clock
subway-clock stop       # close it
subway-clock url        # print its address (includes the device id)
```

If surf crashes, it's reopened within 5 seconds. After a restart (including the
4 AM one) the clock opens by itself once Wi-Fi is up, rotated, with the same
stations and layout.

To change stations, use the phone that's linked. To link a different phone, tap
the screen, then the ⚙️ button, and enter the new code on that phone.

## Moving the clock to a new SD card

Copy `~/.config/subway-clock/device-id` to the new card to keep the same clock
and its settings. Without it, the new install shows a code and you pair again.

## Troubleshooting

**Black screen, touch does nothing, SSH drops.** The Pi probably ran out of
memory and froze. After it restarts (the watchdog or the 4 AM restart does it,
or unplug it), check:

```bash
journalctl -b -1 -k | grep -iE "out of memory|oom|under-voltage"
journalctl -b -1 -n 40
```

**`vcgencmd get_throttled` isn't `throttled=0x0`.** The power supply is too
weak. Use the official 5 V 2.5 A supply.

**Screen rotated wrong.** `subway-clock` applies the rotation in
`~/.config/subway-clock/rotate` each time it starts (setup copies it from a
desktop shortcut that runs `wlr-randr`, if you have one). To change it:

```bash
echo "HDMI-A-1 270" > ~/.config/subway-clock/rotate   # output, then 90 / 180 / 270 / normal
subway-clock restart
```

`wlr-randr` lists your outputs.

**`subway-clock: command not found`.** Open a new terminal, or run
`~/.local/bin/subway-clock`.

## Going back to the old local version

```bash
subway-clock stop
rm ~/.config/autostart/subway-clock.desktop
```

Then restore the `.bak-<date>` files the script made, and start the old
version the way you did before (for example `pm2 start npm --name subway-clock -- start`).
