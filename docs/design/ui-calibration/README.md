# UI calibration set

Examples of Outpost screens the user has judged good or bad. `code.review-visual` reads this folder on every pass, so its rubric scores mean the same thing from one run to the next and it can say which example a new screen is closest to.

## Layout

```
good/<slug>.png   a screenshot of a screen the user called good
good/<slug>.md    why it's good
bad/<slug>.png    a screenshot of a screen the user called bad
bad/<slug>.md     why it's bad
```

Each note starts with the surface, width and colour scheme of its PNG, e.g. `settings · 1440 · dark`, then gives 2 to 5 lines on what makes the screen good or bad. Write about specific things you can see ("the error banner covers the heading"), not general impressions ("feels cluttered").

The PNGs are committed files, cited by their repo path. They aren't `/api/screenshots/` captures: those live in the daemon's runtime dir and aren't kept.

## Filling it

The M2 calibration hold fills this set: the user names good and bad Outpost screens, and a PR step captures each one with `npm run ui:matrix` and commits the cells that show the point alongside a note. Add to it the same way whenever a review's verdict and the user's judgement disagree.
