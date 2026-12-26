# About this project

- **Goal:** bring back a TV that dies in standby about once a week, without anyone pulling the plug.
  It is for owners of such a TV who have a metering smart plug.
- **First version does:** watch a Shelly plug, recognise death in standby, cut the power for five
  minutes and check that the TV came back, log each death, and tell you through a webhook.
- **It leaves out on purpose:** repairing the TV, cutting its power as a routine, and anything that
  needs a cloud account.
- **We know it works when:** a real TV that died in standby is back without help, and a healthy one
  was never cut.
- **Runs on:** an always-on machine with Node 22.18 or newer. It has to install easily on a Raspberry Pi.
- **Technology:** TypeScript on Node with one dependency, as a local daemon, because it then works
  without a cloud and without giving up the plug's other uses.

## Decisions

- **Licence:** MIT.
- **Repository:** public. `main` is protected, with no exceptions.
- **Merging:** agents merge their own pull requests when `ship-pr` allows it. The owner approves none,
  not even for plug switching or CI.
- **Releases:** the owner decides on each one. Agents may prepare it.
- **Reviews:** one independent review.
- **Commits:** the owner is the author, with GitHub's no-reply address. Commits and pull requests don't
  mention AI or link to private pages. Reviews say that an agent wrote them, because all agents post
  under the owner's login.
- **Process:** stage 1 of the owner's agent blueprint: the check command, the scripts, CI, templates
  and a protected `main`. Nothing for many agents at once until it is needed.

## Later decisions

Add a line here: date, decision, reason.
