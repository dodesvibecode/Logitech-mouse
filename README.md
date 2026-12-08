# Mouse Settings

A small G Hub replacement for the Logitech G Pro X Superlight. It sets the polling rate and DPI levels and shows the battery level. Settings are saved in the mouse's own memory, so nothing needs to keep running afterwards.

## Use

1. Quit G Hub. It holds the mouse and overwrites changes.
2. Download `index.html` (it's the whole app) and open it in Chrome or Edge. Firefox and Safari have no WebHID.
3. Click **Connect mouse** and pick the Lightspeed receiver, or the mouse itself if it is plugged in by cable.
4. Change the settings and click **Save to mouse**.

On Linux your user needs access to the hidraw device. Add this udev rule, then replug the receiver:

```
# /etc/udev/rules.d/70-logitech-hidpp.rules
KERNEL=="hidraw*", ATTRS{idVendor}=="046d", TAG+="uaccess"
```

## How it works

The `<script id="hidpp">` block in `index.html` speaks Logitech's HID++ 2.0 protocol over WebHID. It edits the active onboard profile: it reads the profile, changes only the polling-rate and DPI bytes, and writes it back with a new checksum. If the stored checksum doesn't match, it refuses to write. If the mouse is on its read-only factory profile, the edited copy is saved as user profile 1. The memory layout comes from [libratbag](https://github.com/libratbag/libratbag).

`node test.mjs` runs the logic against a simulated mouse.
