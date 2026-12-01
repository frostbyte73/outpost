# UX: flows, navigation and states

A flow written before anyone has used the product fails in predictable ways. It covers only the happy path. It has no way back that doesn't restart. It ends on a "Thanks!" screen with nowhere to go. It shows a blank panel nobody can tell from a failure, and it navigates by the data model instead of by what people came to do. Each of these is cheap to catch on paper and expensive once built. This file is the bar for every action that plans, draws or reviews how a project's screens are used. `SHARED-ui.md` covers how they look.

Precedence: the repo's `CLAUDE.md` / `AGENTS.md` and the project's own files win, then this file.

## Task flows (L2, `experience.md` `## Flows`)

One flow per core activity in the map's backbone. Each flow is a short block:

```
### F1 — Save an article to read later   (walking skeleton)
When I find something long on my phone, I want to keep it, so I can read it properly tonight.
Entry: S-share-sheet
1. S-share-sheet  [Save to Reader] → S-saved-toast
2. S-saved-toast  [Open] → S-reader   |  dismissed → back to the source app
Error: offline → S-saved-toast shows "Saved — will sync"; the article is kept locally
Cancel: the share sheet's own Cancel; nothing saved
Done: S-reader shows the article; [Library] → S-library
```

- **A job story opens it**: When <situation>, I want <motivation>, so I can <outcome>. A flow with no situation is a feature list.
- **Places, affordances, destinations.** Each step names the screen (`S-` id from the map), the control the person uses in `[brackets]`, and where it leads. Write no layout; mockups decide layout.
- **Every decision point has both outcomes**, and every flow has an `Error:` branch and a `Cancel:` branch. "Not applicable" needs a reason.
- **A flow ends somewhere useful.** `Done:` names what the person sees and the next thing they can do from there. A confirmation screen with no onward action is a dead end.
- **One flow is the walking skeleton.** Mark it: the thinnest path that touches every top-level activity once. It is what M1 builds.

## Navigation (L2, the breadboard)

- **Every screen is reachable from the entry.** Every screen also has a way out, and every back or close lands on a named screen. Going back never restarts a flow or loses what the person entered.
- **Navigate by task, not by table.** Top-level navigation items name things people do or places they go. A nav where every item is an entity name ("Users", "Records", "Settings") is the data model showing through; justify it or rename.
- **Information is carried forward.** Something the person already entered or the app already knows is never asked for twice in a flow.
- **Modals are for interruptions.** Use them only for a decision that blocks the current task, a short required input, or a destructive confirm. Everything else is a screen or an inline panel.
- **No front-loaded tutorial.** Onboarding is the core task with help in context. A tour or a carousel needs a stated reason.

## Screen states (L3, each screen's `states`)

- **Every screen that shows data lists** `populated`, `empty`, `loading` and `error`. Add `partial` where some of it can fail, `success` where an action completes on the screen, `no-results` where it filters or searches, and `long-text` where it shows user content. Screens that only collect input list their validation and submit states instead.
- **An empty state names what fills it.** "No articles yet. Share one from any app" with the action, not just "Nothing here". First use, cleared-by-the-user and no-results are different empties; each needs its own line where it can happen.
- **An error state names the recovery** and keeps the person's input. The message says what happened in plain words, whether it's their fault or the app's, and what to do next. Never show a code alone, and never blame the person.
- **Loading has a budget.** Mark each operation in a flow as under 1 s, 1-10 s, or over 10 s. Under 1 s gets no indicator. 1-10 s gets a busy indicator in place, not a full-screen spinner. Over 10 s gets progress and a way to cancel or leave.
- **Writes say what happens offline.** Every flow that saves data names its offline behaviour: queued, refused with a message, or not applicable with a reason.

## Guarding and recovering

- **A destructive or costly action has a guard.** Undo is better than a confirmation, and a review step comes before anything that spends money, sends to other people, or can't be reversed.
- **Every action shows it was received.** A pressed control responds visibly within 100 ms, even if the result takes longer.

## Accessibility you can decide on paper

These WCAG 2.2 AA criteria are settled by the flow, not by the paint. Settle each in `experience.md` or the screen files:

- **2.4.3 Focus order:** the keyboard order follows the reading and task order.
- **2.5.8 Target size:** every target is at least 24×24 CSS px.
- **2.5.7 Dragging:** every drag has a single-pointer alternative.
- **3.2.3 / 3.2.6 Consistent navigation and help:** they sit in the same place on every screen.
- **3.3.4 Error prevention:** legal, financial and data-deleting actions can be reviewed, corrected or reversed.
- **3.3.7 Redundant entry:** nothing is asked for twice.
- **3.3.8 Accessible authentication:** no puzzle or memory test to sign in; paste and password managers work.
- **4.1.3 Status messages:** results and errors are announced without moving focus.

## Reviewing a plan against this file

Walk each flow step by step through the screens: entry, affordance, screen, the state shown on failure, recovery. Look for:

- a step with no screen in the map;
- a screen with no way out;
- a flow with no error or cancel branch;
- an empty or error state that names no action;
- an operation with no time budget;
- a destructive action with no guard.

Each is a finding.
