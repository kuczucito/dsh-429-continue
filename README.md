# dsh-429-continue

**English** | [Polski](readme_pl.md) | [Español](readme_es.md)

A small host-only plugin for [DeepSeekRuntime (DSH)](https://github.com/deepseek-ai). When a session receives an HTTP 429 / rate-limit error, it waits **60 seconds** and then sends this prompt into that same session:

```text
continue
```

## Requirements

- DSH `0.4.0-rc.2` or newer in the `0.4.x` line
- Node.js 20 or newer

## Install from GitHub

### Option A — install from the DeepSeekRuntime GUI (recommended)

1. Open DeepSeekRuntime and go to **Plugins** in the sidebar.
2. Click **Add plugin**. The adjacent menu also offers **Install a third-party plugin**.
3. In **Package name or address**, enter:

   ```text
   https://github.com/kuczucito/dsh-429-continue.git
   ```

4. Click **Install**, confirm in the **Install plugin** dialog, then click **Install** again.
5. If **Enable now** appears, click it.
6. Confirm that `dsh-429-continue` is listed and its component shows **Running**.

### Option B — install the bundle directly through the plugin manager

Install this repository through DSH's plugin manager:

```text
plugin_manager install_bundle https://github.com/kuczucito/dsh-429-continue.git
```

If you prefer the shorthand spec:

```text
plugin_manager install_bundle github:kuczucito/dsh-429-continue
```

The plugin manager installs the package into the active profile, applies its bundle patch, and activates the row `dsh-429-continue`.

### Option C — clone locally, then install the checkout

```powershell
git clone https://github.com/kuczucito/dsh-429-continue.git
```

Then install that local directory through DSH:

```text
plugin_manager install_bundle C:\path\to\dsh-429-continue
```

### Confirm it is active

In the GUI, the `dsh-429-continue` bundle should be listed on the **Plugins** page and its component should show **Running**.

Through the plugin manager, list plugins and look for:

```text
include:dsh-429-continue  moduleName=dsh-429-continue  enabled=true  fiberPhase=active
```

Once active, no further configuration is needed.

### Uninstall

In the GUI, open **Plugins**, select `dsh-429-continue`, click **Uninstall**, and confirm.

Through the plugin manager:

```text
plugin_manager remove_bundle dsh-429-continue
```

## Behaviour

- Intercepts HTTP 429 / rate-limit failures on `agent/request-finish`, before DSH ends the turn as an error.
- Waits 60 seconds, then retries the same model request in place. The 429 does not become a visible turn error.
- Keeps a durable fallback while waiting. If DSH relaunches or the PC reboots during the wait, the fallback is restored, the session is resumed, and `continue` is sent.
- If a 429 still escapes to `agent/error`, it schedules the same 60-second `continue` fallback.
- Duplicate 429s restart the wait from the latest error; a newer non-429 error cancels the pending fallback.
- The `agent/error` fallback skips archived, subagent/side, running, or busy sessions, and sessions with new user/assistant activity since the error.
- The generated fallback message is tagged with source kind `dsh-429-continue`, so it is distinguishable from a human prompt.
- There is no fixed attempt limit.
- The listener is global, so new and existing sessions are tracked independently.
- Pending recoveries are saved to `$DSH_HOME/dsh-429-continue/pending.json`, so they survive a DSH relaunch or PC reboot.
- After a restart, pending entries are restored; entries already due are delivered shortly after the plugin loads.
- A pending record is removed when its timer fires, the in-loop retry takes over, is superseded by a newer 429, or is canceled by a newer non-429 error.

## Files

- `index.js` — plugin implementation and exported helpers.
- `cordis.patch.yml` — bundle patch that inserts the plugin row.
- `test/continue.test.mjs` — unit tests with a deterministic clock.
- `readme_pl.md` — Polish documentation.
- `readme_es.md` — Spanish documentation.

## Development and tests

```powershell
npm test
```

Or run the test file directly without the test-runner subprocess:

```powershell
node .\test\continue.test.mjs
```

The tests cover 429 detection, hidden in-loop retry before a visible turn error, the 60-second delay, cancellation, timer coalescing, stale-timer suppression, cold-session resume, archived-session filtering, subagent filtering, multi-session tracking, persistence across relaunch/reboot, and disposal.

## License

MIT
