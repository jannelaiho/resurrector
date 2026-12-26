# Watt traces

Format: `seconds,output,watts`, one row per poll. Lines starting with `#` are comments.
`resurrector trace ID` prints a recorded death in the same format.

**Every trace here is synthetic.** They were written by `generate.ts` from the
figures in the project plan (about 86 W on, about 2 W in standby, 0 W when dead),
not measured. File names say so too.

| File | What it imitates |
| --- | --- |
| `synthetic-standby-death.csv` | Evening of TV, two hours of standby, then 0 W |
| `synthetic-normal-evening.csv` | Healthy use: input switching, panel maintenance after switch-off, an update, short 0 W dips |
| `synthetic-zero-standby.csv` | A healthy device whose standby really is 0 W, after 35 minutes of panel maintenance |

When a real LG CX death has been recorded, add it as `real-lg-cx-death.csv` and
give it a test next to the synthetic one.
