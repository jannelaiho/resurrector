# TV Resurrector

My LG OLED dies every time I leave it in standby. Red light, then nothing: remote
dead, button dead. Five minutes unplugged brings it back. So I taught a €24
smart plug to notice and unplug it for me.

Ordinary power watchdogs assume a device should always draw plenty of power.
A TV should not: healthy standby is about 2 W. Death is 0 W while the plug is on.
This tool knows the difference.

```mermaid
stateDiagram-v2
    ON --> STANDBY: about 2 W
    STANDBY --> ON: about 86 W
    ON --> DEAD_SUSPECT: 0 W
    STANDBY --> DEAD_SUSPECT: 0 W
    DEAD_SUSPECT --> STANDBY: draws power again
    DEAD_SUSPECT --> RECOVERING: 0 W for 2 minutes
    RECOVERING --> STANDBY: off 5 minutes, on, alive
    RECOVERING --> DEAD_CONFIRMED: still 0 W
    DEAD_CONFIRMED --> STANDBY: a person fixed it
```

> **Status: 0.1, not yet proven on a real TV.** It is tested against a simulated
> plug and synthetic watt traces. Start with `--dry-run`.

## Quickstart

You need Node 22.18 or newer on a machine that is always on, and a Shelly plug
with power metering, Gen2 or newer, on the same network. No cloud account is
needed, and Matter can stay enabled.

```sh
git clone https://github.com/jannelaiho/resurrector && cd resurrector
npm ci && npm run build
cp examples/lg-oled-cx.yaml resurrector.yaml   # set plug.host

node dist/cli.js check           # with the TV in standby
node dist/cli.js test-notify     # if you set notify: a test message arrives
node dist/cli.js run --dry-run   # logs deaths, never touches the plug
```

After a week, look at `node dist/cli.js log`. If every entry was a real death,
drop `--dry-run`.

To keep it running, use [the systemd unit](examples/resurrector.service) or
`docker compose up -d` (config goes in `data/resurrector.yaml`; the compose
file starts in dry-run mode).

## Commands

| Command | What it does |
| --- | --- |
| `run [--dry-run]` | Watches the device and revives it |
| `check [--seconds N]` | Reads the plug and warns about settings or wattages that will cause trouble |
| `test-notify` | Sends one test message to the webhook and says whether it was accepted |
| `log [--limit N] [--json]` | Lists deaths, time in standby before each one, and this month against last |
| `trace ID` | Prints the watts recorded around a death as CSV |

## What it will and won't do

- **It waits for proof.** 0 W only means death once the device has gone from at
  least 30 minutes of non-zero standby back to on. Until then nothing is switched.
- **It tries once, then waits for trust.** After a power cut, the device must be
  seen drawing power for 48 hours before its power is cut again. Time with the plug
  off or unreachable doesn't count, and lasting 0 W starts the count over. If it is
  back at 0 W sooner, you get a message instead, and it has to prove itself from
  the start; until then, 0 W is reported once more and not logged.
  This is there for devices whose healthy standby is 0 W, which this tool cannot
  help. It also means a TV that dies twice in two days needs you the second time.
- **If you know that standby is never 0 W, say so.** Set
  `thresholds.standbyNeverZero: true` and both rules above are skipped, so every death
  is followed by a power cut. A TV that dies in every standby needs this setting,
  because its power draw alone looks just like that of a healthy device that sinks to
  0 W. Run `check` with the device in healthy standby first. If you are wrong, a
  healthy device loses power after being switched off.
- **You choose when the power comes back.** With that setting there are two ways:
  - `recovery.powerBack: manual` keeps the plug off after a death until you switch it on,
    for example from your phone. This suits a TV that would only die again before you
    want it. Leave it off for five minutes first. If you are too quick and the TV
    stays dead, you get a message.
  - `recovery.powerBack: auto`, the default, brings the device back at once. A device
    that dies again within two hours of its last cut waits for its turn.
- **It doesn't insist.** If a power cut doesn't bring the device back, you get a
  message and the plug is left on.
- **It leaves your plug alone.** If you switch the plug off, it stays off. The one
  exception is while a recovery is unfinished, when it can't tell your "off" from its own.
  If you switch the plug on within seconds of a cut, before the tool has seen it off, it
  may switch it off once more.
- **It survives a restart.** A recovery interrupted by a crash or reboot is
  finished on the next start.
- **It speaks up.** With a webhook set, you hear about deaths and recoveries, a
  plug that can't be read for 30 minutes and when it is back, and a database
  that stops being writable. If the database can't be opened at all, `run` exits with an error.
- **It has a failsafe.** The daemon times the cut itself, but it also asks the plug
  to switch back on five minutes later than planned, in case the daemon never
  returns. Turn this off with `recovery.failsafe: false`.

## Configuration

YAML or JSON. Only `plug.host` is required. Unknown settings are rejected, so a
typo can't silently fall back to a default.

| Setting | Default | Meaning |
| --- | --- | --- |
| `device` | `device` | Name used in the log and notifications |
| `plug.host` | | IP address or hostname |
| `plug.switchId` | `0` | Which output, for devices with several |
| `plug.password` | | Or set `RESURRECTOR_PLUG_PASSWORD` |
| `thresholds.deadBelowWatts` | `0.5` | Below this counts as dead |
| `thresholds.onAboveWatts` | `15` | From this up counts as on |
| `thresholds.standbyNeverZero` | `false` | You know that healthy standby draws power, so 0 W always means dead |
| `timing.pollSeconds` | `15` | At most 60 |
| `timing.deadForSeconds` | `120` | How long 0 W must last |
| `timing.offSeconds` | `300` | How long the power is cut |
| `timing.verifySeconds` | `180` | How long the device gets to come back |
| `timing.settleSeconds` | `60` | How long a new state must last to count |
| `timing.armAfterSeconds` | `1800` | How long the proving standby must last |
| `recovery.maxAttempts` | `1` | Power-cycles per death. Up to four times as many if the plug loses contact during each |
| `recovery.powerBack` | `auto` | `manual` leaves the plug off after a death until you switch it on. Needs `standbyNeverZero` |
| `recovery.hoursBetweenCuts` | `2` | With `standbyNeverZero` and `auto`: a new death waits until this long after the last cut |
| `recovery.trustAfterHours` | `48` | Hours of drawing power needed before another cut without `standbyNeverZero` |
| `recovery.failsafe` | `true` | See above. Never used with `powerBack: manual` |
| `notify.url`, `notify.format` | | Webhook, see below |
| `database` | `resurrector.db` | Relative to the config file |
| `traceDays` | `14` | How long watt samples are kept |

`notify.format` is `text` for [ntfy](https://ntfy.sh), `discord` for a Discord
webhook, or `json` (the default) for Home Assistant and everything else. `notify.url`
must be the final address, because redirects are not followed.

## Honesty section

- Power-cycling is a workaround, not a repair.
- Don't use a plug to cut an OLED's power every night. It needs real standby time
  to run its pixel compensation. This tool only cuts power to a TV that is already
  drawing nothing.
- Pulling the TV's cord out of the plug looks the same as death. The plug will be
  cycled once, which is harmless, or stay off with `powerBack: manual`.
- Shelly's documentation does not say what happens to the failsafe timer when the
  daemon switches the plug on first. If it isn't cancelled, the plug turns off once
  more, about five minutes after the recovery, and the daemon turns it back on.
- After replacing the TV, give the new one a new `device` name, or it inherits the
  old one's proof.

## Other ways to run the idea

Neither of these is built.

- **Cloudflare Worker** driven by Shelly's cloud. Needs no hardware, but depends on the cloud.
- **Script on the plug itself.** The neatest option, but the Plug M Gen3 only runs
  scripts with Matter disabled, which means losing Apple Home.

## Development

`npm ci` installs, `npm run check` runs lint, types,
tests and build, as CI does. `npm run demo` shows a death and a recovery on a simulated plug. The detector in `src/state-machine.ts` is a pure
function, and `test/fake-plug.ts` simulates a Shelly with a dying TV behind it. A
recorded real death is very welcome: see [test/traces](test/traces/README.md).

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to help and how to report a security fault.

MIT licence.
