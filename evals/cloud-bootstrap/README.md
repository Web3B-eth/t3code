# Codex Cloud startup

Run from `evals/` with a signed-in Codex CLI, a trusted disposable Cloud environment and its matching local Git checkout. Each case and sample starts a new paid Cloud thread. Setup may fetch the project's live base, advance a clean Cloud checkout and run the project's documented startup scripts. The eval does not publish environment settings.

```sh
pnpm cloud-bootstrap --repo /path/to/repo --env "$CLOUD_ENV" --model "$MODEL" --out runs/startup
```

Use `--binary` for a specific CLI, `--case backlog`, `--case pinned` or `--case no-workspace` for one case and `--samples 3` for repeats. To compare, add `--baseline runs/startup/results.json` with a new output directory. Match model, project, environment and sample counts.

Grade each side of `review.json` against its rubric before opening `answer-key.json`. Verify the reported commits against Git and the tracker rules against the matching project instructions. Check tool use in the Cloud transcript when available. The CLI can omit actions, so an empty action list alone proves nothing. A case fails if half or more samples fail. Keep results private. They include the final reply and can identify the project.
