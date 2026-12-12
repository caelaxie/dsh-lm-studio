# Reproduce the comparison

Use a Mac with `sandbox-exec`, Node 22.19 or later, npm, the `dsh` and `opencode` CLIs, and LM Studio with `lms` on your path. The browser check also needs Google Chrome in `/Applications`. To include the Desktop host checks, install DeepSeek Harness in `/Applications`. The runner prints a skip message when the app is absent. The core benchmark uses only Node built-ins and the installed clients. See [the tested versions](results.md).

## Verify the download

The small `.tgz` file installs the plugin. The larger `.tar.gz` file includes the source, plugin, test runner and recorded evidence. From the directory containing the larger archive and its checksum, run these commands to verify the evidence without running either client.

```sh
shasum -a 256 -c dsh-lm-studio-benchmark-0.1.0.tar.gz.sha256
work=$(mktemp -d)
tar -xzf dsh-lm-studio-benchmark-0.1.0.tar.gz -C "$work"
cd "$work/dsh-lm-studio-0.1.0"
npm run bench:check
node bench/negative.mjs
```

If you are already in the source checkout, use just the last two commands.

## Prepare LM Studio

1. Download two chat models that advertise tool support. Use the models in [the baseline](results/baseline.json) to match this run. Each must fit in memory on its own.
2. Start the local server on `127.0.0.1:1234`. The clean comparison uses the standard unauthenticated loopback endpoint. For full coverage, start with `lms ps --json` returning `[]`, automatic model loading and eviction enabled, and the standard idle timeout. The named-instance probe needs a model with at least a 32K context.
3. Keep the server free of other inference while the comparison runs. Each client sends real prompts and can trigger model loads or eviction. Leave `lms log stream -s server --json` available. The runner starts its own reader.

The benchmark does not start a substitute server when LM Studio is down. Log format changes, unavailable models, a failed isolation check, and absent execution evidence cause failures. Model answers can vary even on the same machine.

## Run the full comparison

From the source directory, run `node bench/run.mjs`. The runner prints a new result directory. You can supply a new directory name as the final argument. The command creates a clean source tree, installs offline, repacks the plugin, and requires an exact byte match with `dist`.

With no models loaded it first [measures a cold start](#measure-cold-starts) for each local client. It then measures the controls and runs the controlled checks. Five alternating trials exercise the real clients. These are followed by the headless, interruption, failure, and live-switch probes, a sixth comparison with the model roles reversed, the browser checks on web and Desktop, every advertised reasoning setting on the pair, and a process restart. The run ends with [named-instance discovery](#observe-live-discovery), a reload after cancellation and concurrent sessions.

Allow several hours and keep the computer awake. The cancellation test waits for the first visible answer while the model is reasoning. A single turn can take more than 15 minutes. Progress appears on standard error. `Round 2 of 5` means round one passed and round two has begun. The runner writes `rounds.json` when the series ends and `verified.txt` when it checks the completed reports.

If models are already loaded, the runner skips the cold comparison, named instances, post-cancellation reload and parallel startup probes. Use a tool-capable model with its usual identifier in that case. The runner never unloads an existing model explicitly. LM Studio can still evict a model when another loads. On a full run the runner releases its own temporary instances after testing. It stops if it cannot identify a load safely.

The runner stops at the first failing assertion. It preserves completed reports and partial comparison records. Use `node bench/check.mjs` to check the shipped evidence without loading a model. Give the command a result directory to verify a fresh run. The checker validates the archive digest, request observations, activity, selections, answers, counts, and derived summary. It does not authenticate who produced the records.

### Continue after a reasoning timeout

If the repeated comparison stopped at the prompt deadline while reasoning events were still arriving, run `node bench/run.mjs --continue-from=/path/to/previous-results`. Use the same server, models and plugin archive. This option accepts one interruption with no visible text, active reasoning and less than 45 seconds idle after at least 885 seconds. That threshold matches the previous 15-minute deadline with 15 seconds reserved for cancellation.

The runner creates another clean installation, copies the completed control reports and saves the entire prior series as `active-reasoning.json`. It reruns the controlled checks, retains only complete rounds, and starts the interrupted round from its first turn in new sessions with a different file value. It records the number kept in `rounds.json` as `resumedAfter`. The verifier compares the retained records with the originals. An incorrect answer, failed idle check or earlier continuation is ineligible. The command leaves the old directory intact.

Run `node bench/negative.mjs` to test the checker itself. It copies the shipped reports to a new temporary directory, changes one observation at a time, and requires the verifier to reject every altered copy. It also requires the original reports to pass before and after those changes.

Use `node bench/run.mjs --controlled` for the offline installation and controlled checks only. These do not touch the real LM Studio server or launch OpenCode. Run `node bench/check.mjs --controlled` with the printed directory to verify those reports again.

## Check a clean checkout

From the package root, run the following commands. None requires an npm download.

```sh
npm ci --ignore-scripts --offline --no-audit --no-fund
npm test
npm run test:host
npm run test:web
npm run test:desktop
npm run repro
```

The unit suite exercises the catalog, HTTP requests, message conversion, and byte-level streaming. The host suite packs and installs the bundle offline in new profiles. It runs the real Harness executables against a controlled loopback server so it can hold a stream open, disconnect, change the catalog, and inject malformed events. The browser check uses a new Chrome profile, opens the web picker, and checks the text before the test server releases the response.

The Desktop check uses the app's packaged profile initializer and web template in a temporary Harness home. It installs the archive with `dsh plugin --profile desktop add --offline` and starts the packaged Desktop host in Electron's Node mode. Chrome opens the local URL returned by that host. This tests the host, plugin, picker and conversation. It does not launch the user's Desktop shell or inspect its settings. Skip the separate `test:desktop` command on machines without the app.

[The seeded test](../bench/differential.test.mjs) runs five fixed seeds. Each generates three shuffled groups of seven actions and a check after each group. Both clients process each action in separate sessions. The test compares the configured stock pi-ai adapter with the plugin and a separate model of the expected selection, answer history, and tool results. The full and controlled runners save `traces.json` with the selected ID, the counts of earlier answers and tool calls, and each client's response and request targets. To isolate a failure, use the printed seed and action prefix. A second differential test changes the selection while an uncommitted read call is in flight.

## Compare the clients on real inference

Use a fresh output directory. Run the commands in sequence so the clients share one idle server. Progress goes to standard error. Each report goes to standard output.

```sh
out=$(mktemp -d)
node bench/cold.mjs > "$out/cold.json"
node bench/real.mjs --baseline > "$out/baseline.json"
node bench/real.mjs > "$out/real.json"
node bench/headless.mjs > "$out/headless.json"
node bench/recovery.mjs > "$out/recovery.json"
node bench/switch.mjs > "$out/switch.json"
node bench/web.mjs --real --screenshots="$out/screenshots" > "$out/web.json"
node bench/web.mjs --desktop --real --screenshots="$out/desktop" > "$out/desktop.json"
node bench/efforts.mjs > "$out/efforts.json"
node bench/real.mjs --resume > "$out/resume.json"
```

For five rounds, run `node bench/repeat.mjs > "$out/rounds.json"` in place of the single `real.mjs` comparison. It alternates client order and checks versions, model pair, and package digest. Run `node bench/real.mjs --mirror="$out/rounds.json"` to exercise the second model as the tool caller. To debug the plugin alone, run `node bench/real.mjs --plugin-only`.

The benchmark uses four independent environments.

| Client | Setup |
| --- | --- |
| Stock Harness | Fresh ACP profile with no plugin or credentials. If it has no local choices, record the error on the default route. |
| OpenCode | Unmodified `opencode acp` with no configuration file. Select a discovered local model through the current session only. |
| Configured stock Harness | Unmodified `dsh acp` with an ephemeral pi-ai provider overlay. It supplies the endpoint, catalog, context limits, and a placeholder credential for this control only. |
| Harness with the plugin | A new ACP profile with a freshly packed archive installed via `dsh plugin --profile acp add --offline`. No provider settings or credentials. |

[The isolation helper](../bench/host.mjs) gives each CLI a separate home, temporary directory, project, and XDG paths. The macOS sandbox restricts outbound connections to loopback and Unix sockets. It denies writes outside the temporary tree and device files. Before running a client, the helper requires `EPERM` from an external TCP probe and a write-access check against the source package. The Harness web and Desktop hosts can also use Electron's temporary asset files. The OpenCode process has no such exception.

The [browser driver](../bench/chrome.mjs) starts Chrome separately with a temporary profile and a debugging pipe. It disables background networking and DNS resolution outside loopback and blocks HTTPS and secure WebSocket page requests. Chrome and the LM Studio application run outside the CLI sandbox.

## Read a report

1. Compare the advertised local choices with LM Studio's native keys. Inspect the default and the reasoning options for the selected model.
2. On model A, the client reads a file holding a fresh random value. The test checks the call and completion IDs and requires the second server request to contain the tool result. The runner deletes the file.
3. Switch to B in the same session. Submit an unknown selection and require rejection. Ask for the earlier answer. Verify that B receives the original call, tool result, and previous answer without performing another read.
4. Switch back to A and ask for the numbers from 1 to 600. The instruction says a later request cancels this task. Wait for visible text or LM Studio's generating state. Cancel at the first visible answer chunk or after 45 seconds without new thought or answer chunks. The runner allows up to five minutes each for execution and generation to start. The interruption and disconnect prompts have a one-hour limit, with 15 seconds reserved for cancellation. Normal prompts have a 15-minute limit. The runner records the number of thought chunks and the idle interval. It stores no thought text.
5. After the ACP cancellation, poll `lms ps --json` for the same loaded model. Require idle state with an empty queue. A missing model, a reported model crash or a wait over two minutes fails the comparison.
6. Tell the model that the new task replaces the cancelled one. Require exactly one request and the exact answer `RECOVERED-42` from the same session. Compare the clients' selected models, stop reasons, answers, and completed tool counts. The plugin must also show live answer text before cancellation. ACP answer comparisons ignore only leading and trailing whitespace.

The separate `switch.mjs` probe selects B while A is processing the prompt. It checks whether the client accepts the selection before completion, whether A finishes its request, and whether B receives A's answer on the next turn.

The `efforts.mjs` probe selects each reasoning option through ACP. It sends the same plain request for `OK` every time. It checks the exact value in the server's request record, execution model, streamed reply and absence of tool activity. An unexpected tool notification triggers cancellation and fails the check. In the result, `sent: null` means the client omitted the parameter and used the model default. Pass the path to `rounds.json` as an argument to select the same model pair as the repeated comparison.

The `--resume` probe reads and removes the file on A. Each client selects B, closes its session, exits and starts again. The runner uses `session/resume` on the saved ID. It checks the selection before prompting B and requires the original answer and tool history without another read.

The main comparison gives each client the same instructions. The log reader looks for the first 40 characters of each instruction in requests during that turn. It records model IDs, tool counts, call and result IDs, proof-presence flags, and execution records. The file probe saves the expected value independently and rejects any request with that answer in a user message. Extra execution records can include title generation. The reports omit raw log bodies, credentials, home directories and reasoning text. Raw logs remain under LM Studio's own retention policy.

## Measure cold starts

Start with `lms ps --json` returning `[]`. Skip `bench/cold.mjs` when running the individual commands with a model already loaded. The cold comparison launches each client in a separate process. It requests one file read and checks the exact answer, completed tool count, call ID and result. Between clients it releases only a single idle, expiring instance matching the requested key, with no queue and a last-use time within one second of the measured response. It leaves the last model loaded for the repeated comparison.

The cold OpenCode probe counts any extra identical initial requests separately. It requires the same hash of each logged request body, with no tool result until the final request. The main comparison requires exactly two tool-enabled requests for the read from every client. Starting the main comparison directly with an empty load list can expose [a third request](results/extra-request.json).

These shorter commands each require an initially empty load list. Run one at a time, allowing LM Studio to release the model between them.

| Command | What it measures |
| --- | --- |
| `node bench/real.mjs --first=opencode` | A single OpenCode file read, including logged request hashes. Use `--first=manual` or `--first=plugin` for the two Harness variants. |
| `node bench/load-race.mjs` | A pair of simultaneous one-token requests directly to LM Studio, repeated with the model loaded. Check the HTTP status and final stream marker for each. The cold outcome depends on timing. |
| `node bench/parallel.mjs` | Two independent sessions sharing one installed plugin process. The probe requires exactly two requests and two distinct correct replies both before and after the model loads. |
| `node bench/real.mjs --reload` | Read a file, delete it, cancel a live answer and release the test's idle load. Confirm that nothing is loaded. The same session must recall the file in one request, using the same model and tool result IDs. Reasoning is disabled for this probe where supported. |
| `node bench/abort.mjs` | A single direct HTTP stream, disconnected after the first visible chunk. Records whether the engine stays loaded and whether a separate one-word request succeeds. The script uses no client adapter. |

## Break and restore a real connection

[The recovery probe](../bench/recovery.mjs) installs only into a temporary Harness ACP profile. It sets the plugin's port to a loopback relay for fault injection. The relay forwards generation to the same real LM Studio instance. The baseline and repeated trials use the default port directly.

The relay returns 503 during startup, restores the catalog, and withholds the final `[DONE]` marker after LM Studio finishes a tool call. The read must stay unexecuted. On the next turn it returns 429 after a successful read and changes the file. The retry must contain the original result and the same ID. The probe then closes the TCP connection after ACP displays text. A second catalog outage must block dispatch. After recovery the model must repeat the original file value from history with the file deleted. On models that support it, the final turn also checks that choosing `off` sends `none`.

The relay counts requests itself. This probe uses the start of each instruction to correlate the server logs. Repeated synthetic labels affected one model's response after two interrupted prompts. The [short reproducer](../bench/marker.mjs) isolates that effect.

## Observe live discovery

Run `node bench/discovery.mjs` with the server running and no models loaded. It refuses to start if an instance is already loaded. It opens isolated OpenCode and Harness sessions, loads the first tool-capable 32K model under a random instance ID, and checks passive picker updates and selection. It unloads the test instance, verifies that a stale selection cannot submit a request, then reloads the same name with a 16K context and checks history. It targets only the generated ID for cleanup and gives the load a five-minute idle limit.

Run `node bench/discovery.mjs --opencode-only` to check the named instance in the existing session, a new session and a restarted OpenCode process. This shorter reproducer never installs the plugin.

Run `node bench/discovery.mjs --reserved` to check the installed plugin with a real instance named `@lmstudio/auto`. The probe uses the same load, removal and reload sequence. It verifies the picker value and the exact ID sent to LM Studio. This test also requires an empty load list. The full cold run includes all three discovery probes.

## Reproduce upstream behavior

Run `node bench/upstream.mjs` for stock Harness. It holds a local stream open after one text delta and compares the internal event with ACP and headless JSON. It also switches between two 32K models with stock compaction settings and tries an image after a text-only connection switches to a vision model. Run `node --test --test-name-pattern="headless adoption" bench/profile.test.mjs` to reproduce the headless default change.

Run `node bench/real.mjs --repro-interruption` for the shortened OpenCode case. Use `--repro-interruption=plugin` for the installed plugin or `--repro-interruption=manual` for configured stock Harness. These probes cancel a long response and immediately ask for the literal reply. They skip the idle check and do not explicitly replace the earlier task. The full runner includes the OpenCode and plugin probes.

Inspect `reproduction.cancelledPromptInHistory`, `reproduction.matches`, the request hashes, execution list and any reported model crashes. These observations are diagnostic. The repeated comparison separately enforces a single request, no new tools and an exact answer. The original [failed answer](results/interrupted-prompt.json) and the later [model process crash](results/engine-error.json) both followed a file read and switch. The short probe exercises the same immediate transition. The model response and occurrence of a crash can vary.

Run `node bench/real.mjs --repro-count` with model A loaded or with no models loaded to replay [the stock Harness failure](results/stock-count.json). It launches only the configured, unmodified Harness control. It uses the same file contents, four instructions and trial labels as the failed session. It reads the file, switches to B, returns to A, cancels the count and waits for idle before requesting `RECOVERED-42`. If the model resumes counting, the exact-answer assertion fails and the report on standard output includes the response. Tool IDs, host messages and model output can vary.

For a shorter server-only test, start with no models loaded and run `node bench/abort.mjs qwen/qwen4-35b-a3b`. Leaving the response body loop closes the connection at the first answer chunk. Inspect `afterCancel` and `recoveryStatus`. To exercise the full sequence with a tool call and switch, run `node bench/real.mjs --baseline`. In both recorded [engine exits](results/channel.json), LM Studio logged an uncaught exception on a terminated channel just after the disconnect. The error is intermittent. The standalone probe need not trigger it. The [reload check](#measure-cold-starts) independently tests recovery after loss of the active instance without requiring a crash.

Run `node bench/marker.mjs` with the tested Qwen MLX model available to reproduce the ambiguous recovery history. It obtains the system message from stock Harness using a temporary local endpoint. It then sends a short, fixed conversation with a recorded read result directly to LM Studio. No plugin or tool execution is involved. It compares the original labels with unlabelled requests, a single read instruction and an omitted counting request. A different model build can resolve these instructions differently.

Run `node bench/effort-tools.mjs` with `qwen4-35b-a3b-uncensored` available to reproduce the [unexpected tool request](results/effort-tools.json). This script captures the stock client’s messages and tool declarations using a temporary endpoint. It closes the client before sending two direct requests to LM Studio. Both use seed 42, temperature zero and reasoning set to `none`. The first user message begins with `Effort-95f4b90706. ` and the second omits that prefix. Inspect both `stop` and `calls`. The model can emit the expected text and also return a tool call. The script never executes a returned call.

Run `node bench/default-effort.mjs` to compare the server default with a named reasoning setting. It uses seed 42, temperature zero and a 128-token cap. It sends each prompt twice in opposite orders, then once with reasoning disabled. An in-memory keyed digest compares the response blocks without storing their text or the digest. The report keeps equality flags, usage and chunk counts.

Run the following against the tested LM Studio installation with `qwen/qwen4-35b-a3b` loaded. Omit the final argument on a machine without this draft ID to test only reasoning controls.

```sh
node bench/lm-studio.mjs qwen4-35b-a3b-dflash2
```

This sends one-token requests directly to LM Studio. It compares `off` with `none`, then checks whether the optional extra ID is missing from the native catalog and resolves to another model. These reproducers assert the observed upstream behavior. Recheck the evidence if a newer host fixes it.

## Check the distributed archive

```sh
(cd dist && shasum -a 256 -c SHA256SUMS)
packdir=$(mktemp -d)
npm pack --offline --ignore-scripts --pack-destination "$packdir"
cmp "$packdir/dsh-lm-studio-0.1.0.tgz" dist/dsh-lm-studio-0.1.0.tgz
```

Fresh runs record the distributed package digest in `archiveSHA256`. The shipped reports predate the license addition, so their verifier uses the [original installed archive](results/installed.tar.gz). Use the tested npm version to reproduce the tar headers.
