# OpenCode

On the host install OpenCode 2.0.18+ (`npm install -g @opencode/cli`), run `opencode auth login` and enable **Settings → Providers → OpenCode**. Version 1.14.19+ has limited support. **Don't run both versions together.** Version 2 converts the shared database. The updater doesn't switch major versions.

## Local or external server

- **Managed local server** (default): Leave **Server URL** empty. Uses your configured password, `OPENCODE_SERVER_PASSWORD`, or a generated password.
- **External server**: Set **Server URL** and password in provider settings (does not forward local `OPENCODE_SERVER_PASSWORD`).
- **Updating a local service**: When **Server URL** points to a local OpenCode background service (using its exact host/port—`127.0.0.1` for `0.0.0.0`, `[::1]` for `[::]`, not `localhost`), T3 Code upgrades the CLI and restarts the service (interrupting active turns; configure service env vars with `opencode service set env <name> <value>`). Other external servers must be restarted manually.

## Continue a conversation privately

With **Start threads as temporary** on, pick an OpenCode model from another provider’s ordinary conversation on desktop or web. After a completed reply, **Continue in a temporary thread** opens a copy through that reply. Check the temporary indicator before entering private information. Your draft stays in the original. The new provider receives context on your first send, subject to its context limits. **Continue in this thread** instead keeps future messages in the ordinary history.

Enable **Settings → Labs → Thread groups** to see both together. Each new continuation has separate OpenCode storage. Replies do not return to the source, and settling the temporary thread leaves the original intact.

Both use the same files by default. In a Git workspace, choose a new worktree to start from the current commit without uncommitted changes. Neither option restricts file access. Keep sensitive output out of shared files.

## Temporary threads

With OpenCode 2 and an empty **Server URL**, a thread can be [temporary](./thread-sidebar.md#temporary-threads): settling it deletes it. Turn on **Start threads as temporary** in the provider's settings to make this the default for threads you start.

Each temporary thread has its own OpenCode server and data folder, which T3 Code deletes with the thread. This has a few effects:

- Sign-ins made inside OpenCode are not available there. Use an API key from your OpenCode config or the provider's environment.
- The thread does not count toward the token usage T3 Code shows.
- On Windows, commands the agent runs can also store their data in that folder and lose it with the thread.

## Approvals and compaction

**Allow for workspace** applies to all sessions sharing it. Prefer **Allow once** on shared servers. Auto behaves like Supervised.

Use `/compact` manually. Background compaction can use tokens even for unused summaries. On 2.3.1+ change **Settings → Labs → Background compaction** and restart the managed server. Configure external servers directly.

T3 Code passes unparseable `OPENCODE_CONFIG_CONTENT` (such as an unquoted `{env:CONFIG}`) through unchanged. Background compaction can then stay on with Labs off. Set `compaction.background` to `false` in OpenCode to disable it.

Restart external servers yourself and refresh provider status after updates or credential changes.
