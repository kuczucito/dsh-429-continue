# dsh-429-continue

A small host-only plugin for [DeepSeekRuntime (DSH)](https://github.com/deepseek-ai). When a session receives an HTTP 429 / rate-limit error, it waits **60 seconds** and then sends this prompt into that same session:

```text
continue
```

## Requirements

- DSH `0.4.0-rc.2` or newer in the `0.4.x` line
- Node.js 20 or newer

## Install from GitHub

### Option A — install the bundle directly from GitHub (recommended)

Install this repository through DSH's plugin manager:

```text
plugin_manager install_bundle https://github.com/kuczucito/dsh-429-continue.git
```

If you prefer the shorthand spec:

```text
plugin_manager install_bundle github:kuczucito/dsh-429-continue
```

The plugin manager installs the package into the active profile, applies its bundle patch, and activates the row `dsh-429-continue`.

### Option B — clone locally, then install the checkout

```powershell
git clone https://github.com/kuczucito/dsh-429-continue.git
```

Then install that local directory through DSH:

```text
plugin_manager install_bundle C:\path\to\dsh-429-continue
```

### Confirm it is active

List plugins and look for:

```text
include:dsh-429-continue  moduleName=dsh-429-continue  enabled=true  fiberPhase=active
```

Once active, no further configuration is needed.

### Uninstall

```text
plugin_manager remove_bundle dsh-429-continue
```

## Behaviour

- Listens for `agent/error` and matches HTTP 429, rate-limit codes, and common rate-limit messages, including nested causes.
- Keeps one pending timer per session. Duplicate 429s restart the 60-second wait from the latest error, so only one `continue` is sent.
- A later non-429 error cancels the pending timer.
- At delivery time it skips the prompt if the agent is gone, is a subagent/side session, is running, already has queued inbox work, or has received new user/assistant activity since the error.
- The generated message is tagged with source kind `dsh-429-continue`, so it is distinguishable from a human prompt.
- If the automatic `continue` itself hits 429, another 60-second wait starts. There is no fixed attempt limit.
- Pending timers live in the DSH host process; a host restart clears them.

## Files

- `index.js` — plugin implementation and exported helpers.
- `cordis.patch.yml` — bundle patch that inserts the plugin row.
- `test/continue.test.mjs` — unit tests with a deterministic clock.

## Development and tests

```powershell
npm test
```

Or run the test file directly without the test-runner subprocess:

```powershell
node .\test\continue.test.mjs
```

The tests cover 429 detection, the 60-second delay, timer coalescing, stale-timer suppression, subagent filtering, and disposal.

## License

MIT
