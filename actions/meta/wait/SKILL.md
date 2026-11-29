---
name: meta.wait
description: Pause the job between steps — either a timer that continues on its own (`duration_sec`), or a hold that waits until the user says OK and clicks Resume. Use a timer to let a deploy bake; use a hold when the job can't go on until something outside it has happened that the user will confirm (a change reaching prod, a teammate finishing a ticket). Nothing else ends it — the daemon doesn't watch for the event. Anything the user has to do or decide is `meta.session`. Builtin runner — the daemon spawns no session.
outpost:
  kind: action
  category: meta
  side_effects: none
  runner: builtin
  retries: 0
---

# meta.wait

A daemon-side pause between steps. It spawns no session and does nothing while it waits. It is one of exactly two things:

- **A timer** — `duration_sec` set. The job continues on its own once that many seconds have passed. The user can Resume early.
- **A hold** — no `duration_sec`. The job waits, for as long as it takes, until the user clicks **Resume** in the PWA.

Either way the user can abandon the job instead. Nothing else ends a wait: the daemon doesn't check whether a deploy landed or a ticket closed, and a session the user opens on the step can't resume it.

## When to use it — and what to use instead

| The job has to… | Plan |
|---|---|
| let a known amount of time pass (a canary bake, a cache TTL) | `meta.wait` with `duration_sec` |
| wait until something outside it has happened, which the user will confirm: "until #412 is live in prod", "until Sam lands ENG-1234" | `meta.wait` with no `duration_sec` |
| have the user do, check or decide something (promote a ring, test a build by hand, sign off content) | `meta.session` |
| find something out (is staging healthy? did the deploy succeed?) | `read.investigate` |

A `meta.wait` never stands in for work this job could do itself: a deploy this job ships is an `orchestrated` PR step (the merge IS the deploy) or `write.run-github-workflow`, not a wait.

## Inputs

- `reason` — required. What the job is waiting for, in one sentence: "Let the canary bake", "Until PR #412 is live in prod". Shown on the step and on the cockpit board. For a hold, write it so the user knows when to click Resume.
- `duration_sec` — optional whole seconds, 1 to 604800 (7 days). Set it for a timer; omit it for a hold.

The user can open a session on the parked step — an ordinary session under their own permissions, pre-loaded with the job, this wait's `reason` and the earlier steps' outputs — to look around before resuming. It opens in the step's `workspace`: `readonly` on the repo where that looking happens, or `none` to have the user pick. Never `writable`.

## Output

`{resumed_by: "timer"}` when the timer ran out, `{resumed_by: "user", note?}` when the user clicked Resume. Neither is reviewed by the planner unless the user typed a note, in which case it is ("deployed, but behind a flag that's off" can change the plan).
