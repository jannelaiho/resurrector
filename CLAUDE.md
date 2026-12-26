# TV Resurrector: rules for agents

A Node/TypeScript daemon that watches a smart plug, notices when a TV has died in
standby, and power-cycles it once. It controls mains power to a real TV.

## Commands
`npm ci` · `npm run check` (types, tests, build; CI runs the same) ·
one test: `node --test --test-name-pattern "second death" test/state-machine.test.ts`

## Map
- `src/state-machine.ts`: the detector. Pure: no clock, network or disk.
- `src/daemon.ts`: polls, saves state, then performs what the detector asked for.
- `test/fake-plug.ts`: a simulated Shelly with a TV behind it, on a virtual clock.
- `test/traces/`: written by `generate.ts`; change that, not the CSV files.

## Rules
- Never cut power without proof of death. When in doubt, do nothing and notify.
- `--dry-run` must never switch the plug.
- Save state before switching the plug, so a crash can't leave the TV off.
- The saved state and the SQLite schema outlive upgrades: add fields, handle old rows.
- Label made-up traces as synthetic. Never present them as recordings.
- No native dependencies. It has to install easily on a Raspberry Pi.
- Imports use `.ts` extensions, and syntax must be erasable (no enums or parameter properties).
