# Recover a Codex Cloud reply

The standard `codex exec --cloud` exits when the reply stream ends. Its `resume` command submits another prompt. It cannot steer an active turn or recover a missed reply.

For automatic recovery, build the separate Cloud executable on each server host. Use Git, curl, Python 3.12+, Rust 1.99.1 with Cargo, a C/C++ toolchain, pkg-config and OpenSSL development headers. The build fetches the pinned [Codex 0.180.0 sources](https://github.com/openai/codex/tree/cc8ab2ea5654c15673ca3095fee461c88429a0c3) under Apache-2.0, applies this directory's patches in a disposable checkout, and runs the Cloud exec regression test. Keep the upstream license and notices with any redistributed binary.

```sh
scripts/codex-cloud/build.sh "$HOME/.local/bin/t3-cloud-exec"
```

Set `T3CODE_CODEX_CLOUD_EXEC` to that absolute executable path in the Codex Cloud provider environment. Keep the normal Codex binary configured for model discovery and login checks. The host launcher, if configured, must accept the companion as an executable. Unset the override to return to the stock CLI. An invalid override fails the launch. T3 never retries submission on another binary.

On a transient disconnect the companion uses Codex's own Cloud attachment and paginated history APIs. It keeps the original account, thread, admitted turn and output processor. It can resume observation while the turn runs or fetch the completed reply after a gap. A reattached turn also checks saved status in case it finished during the gap. T3 waits for an explicitly marked final answer before reporting a recovered completion. If Cloud supplies only progress or unmarked text, check the original conversation. Recovery has a bounded wait and retry count per outage. It only works while the original process is alive. It cannot recover past runs after a server restart, answer approval requests or infer whether a disconnected turn was cancelled. Check the conversation in ChatGPT when remote status is unknown.

The server logs connection state, elapsed time, exit code when available and a restricted cause such as EOF, timeout or a gRPC status code. Prompt text, raw transport errors and credentials stay out of these diagnostics. A recovery notice appears in the existing timeline. A failed connection means local tracking ended. The remote job may continue.
