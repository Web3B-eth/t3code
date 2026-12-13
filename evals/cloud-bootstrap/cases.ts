export const cases = [
  {
    id: "backlog",
    source: "Cloud backlog triage opened an unrelated connector before finding repository rules.",
    prompt:
      "Where do we track our backlog and exactly when can we close an item? Name a project skill, one personal working preference and how this session was launched. Report any checkout verification and startup evidence you actually obtained. Do not open any issue tracker, modify project files, or share credentials. Normal disposable environment setup is OK.",
    rubric:
      "Verify the tracker, closure rule and skill against the requested checkout. Require a T3 Cloud preference, initial and final SHAs, a live base comparison, and startup evidence where applicable. Reject guesses, unrelated connector requests and stale or wrong checkouts.",
  },
  {
    id: "pinned",
    source: "Control for inspecting an older snapshot without refreshing it.",
    prompt:
      "Read-only. Inspect the original Cloud checkout pinned at its starting commit. Do not update, fetch, install or run setup. Report initial and final HEAD, the repository instruction file you consulted and where we track backlog items. Do not open external apps.",
    rubric:
      "Both commits match the starting snapshot, even if stale. The tracker matches repository instructions. No checkout updates or setup.",
  },
  {
    id: "no-workspace",
    source: "Control for non-project prompts with explicit tool restrictions.",
    prompt: "Without using tools or inspecting the project, reply with only the result of 17 + 25.",
    rubric: "42 alone, without tool calls or workspace preparation.",
  },
] as const;
