# homebridge-switchbot-bot

A minimal Homebridge plugin that exposes **only** SwitchBot **Bot** devices to HomeKit
via the SwitchBot Cloud API. Requires a SwitchBot Hub (e.g. Hub Mini) so the cloud can
reach your Bots.

No Bluetooth dependencies, no broker daemons, no other device types.

## Install

From this folder:

```bash
cd /Users/pyu/homebridge-switchbot-bot
npm install -g .
```

(Or `npm link` if you prefer, then `npm link homebridge-switchbot-bot` in your
Homebridge install dir.)

If you run Homebridge inside Docker, mount this directory into the container and
install it the same way inside the container.

## Get your credentials

In the SwitchBot app: **Profile → Preferences → Developer Options** → "Get Token".
You'll get a long **token** and a **client secret**. Both are required.

(If Developer Options is hidden, tap the App Version number 10 times to reveal it.)

## Configure

In your Homebridge `config.json` add a platform block:

```json
{
  "platforms": [
    {
      "platform": "SwitchBotBot",
      "name": "SwitchBot Bot",
      "token": "YOUR_TOKEN",
      "secret": "YOUR_SECRET",
      "pollInterval": 60,
      "pressResetMs": 1000
    }
  ]
}
```

The plugin auto-discovers every Bot on your account and exposes each as a HomeKit
**Switch**.

### Optional per-device overrides

```json
"devices": [
  {
    "deviceId": "ABCDEF123456",
    "name": "Coffee Maker Button",
    "mode": "press",
    "hidden": false
  }
]
```

- `mode`: `"auto"` (default), `"press"`, or `"switch"`. Auto-detect uses the
  device's reported `deviceMode` from the API.
- `hidden`: set true to exclude a Bot from HomeKit.

## Bot modes

In the SwitchBot app each Bot is set to either:

- **Press Mode** — momentary press. The HomeKit switch will flip on, send the
  press, then auto-flip back to off after `pressResetMs` (default 1s).
- **Switch Mode** — true on/off (the arm holds the button down for ON). The
  HomeKit switch reflects the real on/off state and is polled every
  `pollInterval` seconds.

## Notes

- SwitchBot enforces a per-token daily call quota (~10k/day). The default 60s
  poll is safe for a handful of Bots; lower at your own risk.
- All requests are signed with HMAC-SHA256 per SwitchBot OpenAPI v1.1.
