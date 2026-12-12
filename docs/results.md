# LM Studio integration results

The installed plugin found a new LM Studio instance in an open session. It used that instance, refused to send a prompt after removal, and recovered the original answer when the instance returned. OpenCode 2.5.1 listed the two base models but rejected the instance ID. [Compare the recorded sessions](results/discovery.json).

These results cover the versions and models below. They measure routing, controls, event delivery, tool execution and recovery. They do not establish a throughput advantage or guarantee every future host, model, or prompt. See [how to reproduce the runs](benchmark.md) and [the design decisions](decisions.md).

The [verified results](results/verified.txt) cover 66 controlled checks, 240 client actions and 15 completed sessions in the five-round comparison. All 15 sessions matched on the file read, switch, cancellation and recovery. The plugin started locally in all five rounds. OpenCode required a session selection in each round. Both showed answer text before cancellation.

The [archive installed during the benchmark](results/installed.tar.gz) has SHA-256 `c27d12e3b5a4bd28c04c3181546671f41518aae38ba518c4593fca31f14a46be`. The [current distribution](../dist/dsh-lm-studio-0.1.0.tgz) adds the Apache 2.0 license, its package identifier and a README link. All seven runtime modules and the Harness patch are byte-identical. Run `node bench/check.mjs` to verify the saved installations against the original archive and the current distribution against its [checksum](../dist/SHA256SUMS). [The negative tests](../bench/negative.mjs) rejected [25 altered reports](results/mutations.txt).

The release evidence spans several clean installations. I retained two complete rounds after [a reasoning timeout](#repeated-comparisons) and started the affected round again in fresh sessions. After [a separate model response included unexpected tool calls](#live-switching-and-the-harness-interfaces), I reran the reasoning check with plain text and ran the remaining probes individually. The package digest stayed the same. The reports include the stopped attempts. The [full runner](../bench/run.mjs) runs all stages in order from a clean checkout.

## Starting point

[The original baseline](results/baseline.json) began at 13:08 UTC on 12 December 2026, before the plugin was built. The [native catalog](results/catalog.json) contained two chat models, one embedding model and no loaded instances.

| Clean client | Initial selection | Native chat keys offered | Result |
| --- | --- | ---: | --- |
| Stock DeepSeek Harness | `deepseek-official/deepseek-v4-flash` | 0 | The default request stopped for lack of `DEEPSEEK_API_KEY`. |
| OpenCode | `opencode/muse-ember-1.1-free` | 2 | Selecting LM Studio for the test session enabled local inference. |
| Configured stock Harness | Local model A | 2 | The stock pi-ai adapter worked with a temporary provider definition, endpoint, model list, and placeholder credential. |

The two working controls read the fresh file value `C71324D3`, recalled it after the file was deleted and the model changed, and returned `RECOVERED-42` after switching back. The [control overlay](../bench/control.mjs) is generated only for the configured Harness comparison. Each OpenCode process runs with a temporary home and project. The comparison never writes an OpenCode configuration file.

In the [release baseline](results/repeated-baseline.json), OpenCode and configured Harness both returned `61E7F0B2` on the first two turns. Both cancelled on model A and recovered in one request. OpenCode showed an answer chunk before cancellation. Stock Harness showed none. Earlier controls used [`F1AE8163`](results/first/repeated-baseline.json), [`240F5139`](results/window/baseline.json) and [`6D7F6309`](results/pre-count-baseline.json).

## Repeated comparisons

All five rounds in the [release series](results/rounds.json) passed. The series ran from 18:48 to 20:26 UTC on 12 December 2026, including the interruption below. Each round used a new random file value shared by the three local clients. Every client had its own home, project and session. The first client alternated between OpenCode and the plugin.

The [first two release rounds](results/active-reasoning.json) passed. In the next attempt the plugin emitted 1,697 thought chunks in 885 seconds and no answer text. The test stopped at its cancellation deadline with zero milliseconds idle. This attempt failed the visible-output requirement and is excluded from the completed-session counts.

I used [the continuation command](benchmark.md#continue-after-a-reasoning-timeout) to preserve that attempt and retain the two complete rounds. The interruption probe now allows an hour for active generation and still stops after 45 seconds without activity. The installed archive, clients, model pair, prompts, visible-output requirement and recovery checks stayed the same. The continuation reran the controlled tests and started round three in new sessions.

In the 15 completed sessions, the server received 75 streamed requests with tools. None included the file value in a user message. Each client read the file once on A, rejected an unknown selection, and recalled the value on B after deletion. The original tool call and result IDs matched on the next request. Each client then cancelled a reply on A and recovered on A with a single request. The 75 requests exclude background work such as title generation.

| Client | Matching sessions | Started locally | Visible text before cancel | Chunks for the recovery answer |
| --- | ---: | ---: | ---: | ---: |
| OpenCode | 5/5 | 0/5 | 5/5 | 1 each time |
| Configured stock Harness | 5/5 | 5/5 | 0/5 | 1 each time |
| Harness with the plugin | 5/5 | 5/5 | 5/5 | 6 each time |

The last column counts ACP answer events for the same visible text, `RECOVERED-42`. Clients can group many tokens into one event. Configured Harness produced no answer event before the 45-second inactivity cutoff. The separate [held-stream test](results/upstream.json) isolates its buffering behavior.

The [first candidate series](results/initial-release.json) ran from 14:50 to 15:18 UTC. The [second candidate series](results/window/rounds.json) ran from 16:18 to 16:53 UTC. They used the same earlier package with SHA-256 `604d86e4d3860b57be0c1bd66364a8a7a693a0411d7521552eba5479510d19e4`. Each produced the same counts as the table above. The [stopped run](#failure-recovery) between them is reported separately.

The next table measures the interval from detecting generation to cancelling at the first visible answer. The median ordering reversed between the two candidate series. The release used the revised counting instruction. Loading, inference settings, previous messages and client event grouping affect these observations. The intervals cannot isolate provider overhead.

| Series | Client | Minimum (s) | Median (s) | Maximum (s) |
| --- | --- | ---: | ---: | ---: |
| Release | OpenCode | 6.0 | 54.8 | 1,134.3 |
| Release | Harness with the plugin | 1.8 | 23.4 | 369.8 |
| Second candidate series | OpenCode | 2.9 | 125.0 | 220.9 |
| Second candidate series | Harness with the plugin | 0.5 | 10.9 | 168.2 |
| First candidate series | OpenCode | 0.6 | 3.6 | 104.2 |
| First candidate series | Harness with the plugin | 1.2 | 86.0 | 202.9 |

Model A advertises `high` as its default. The plugin requested it explicitly. OpenCode omitted the field. In [a direct comparison](results/default-effort.json), both settings produced identical response blocks on each of two fixed prompts in both orders. On the counting prompt, all 128 tokens under both settings were reasoning tokens. The short prompt completed under both. Turning reasoning off changed both results. This check covers the supplied prompts, seed, sampling settings and output cap.

## Live switching and the Harness interfaces

In [the in-flight switch](results/switch.json), all three clients accepted B before A finished. The active response still came from A. LM Studio executed the next request on B, with A's answer in the messages. All three returned `C74436C0` on both turns.

In [the reverse comparison](results/mirrored.json), the GGUF model B performed the file read. The MLX model A recalled `6BBD26C9`. All three clients switched back to B, cancelled and recovered. The plugin again delivered answer text before cancellation.

In [the restart comparison](results/resume.json), each client read the file on B, selected A and exited before prompting A. After starting a new process, each resumed the saved session with A selected, the previous answer and the original tool IDs. Each recalled `7DBA5B36` without another read.

The [reasoning check](results/efforts.json) exercised every option through ACP. Each of the seven choices produced a single streamed `OK` on the intended model. The server received `none` for Off and used its default for On. The other choices sent `low`, `high` and `xhigh` respectively. OpenCode's ACP model entries did not expose those settings on these routes.

In a [stopped reasoning check](results/efforts-interrupted.json), model B returned `OK` and requested a shell command despite the instruction to use no tools. I stopped the isolated client. The [13 recorded tool results](results/effort-log.json) show two sandbox errors and five cancelled permission requests for shell access. A read of a temporary path failed. Four searches found no files. A directory lookup returned the temporary working directory. No shell command succeeded.

The [direct reproducer](../bench/effort-tools.mjs) sent two requests with the stock tool declarations after closing the client. Neither could execute tools. With the original trial label the model [returned both `OK` and a shell request](results/effort-tools.json). Without the label it returned only `OK`. The revised probe sends identical plain text for each reasoning option, cancels on a tool notification and requires zero tool events. All seven choices passed with zero tool events. The host remains responsible for permissions on tools it declares. A natural-language instruction cannot enforce a permission boundary.

The [web run](results/web.json) started on B. Its [picker](results/screenshots/picker.png) shows both models and the loaded badge. The [second reply](results/screenshots/switched.png) came from A. The [packaged Desktop host](results/desktop.json) started on [A](results/desktop/picker.png) and switched to [B](results/desktop/switched.png). In both profiles the second model received the first answer. The browser tests used separate Chrome profiles. The Desktop test used the app's host and profile initializer without launching its native window.

The [headless run](results/headless.json) returned `LOCAL-ALPHA-29` and reported 5,853 input tokens and 63 output tokens.

## Failure recovery

In [a stopped comparison](results/stock-count.json), all three clients passed round one. In round two the plugin read `B1005DB1`, switched models and recalled the value. It switched back, cancelled a live reply and returned `RECOVERED-42`. The configured stock Harness control also read and recalled the value. Its recovery request retained the original tool result, answer and cancelled prompt. LM Studio generated every number from 1 through 600. The test stopped before OpenCode's cancellation. Both recovery turns used one request and executed no tools. The [cold reads](results/pre-count-cold.json) and [control baseline](results/pre-count-baseline.json) from this run passed.

The [stock-only reproducer](benchmark.md#reproduce-upstream-behavior) restores those four instructions and the file value. A [shorter direct replay](results/count-trial.txt) with reasoning disabled and seed 42 produced the requested reply with and without the trial labels. This leaves the cause unresolved. In the release comparison every client receives the same instructions without synthetic labels. The counting instruction itself now says a later user message cancels it. The test still requires a visible plugin answer before cancellation and exactly one recovery request with the expected answer.

In a separate [clean run](results/recovery-extra-request.json), four complete rounds passed. On the fifth round, OpenCode returned the right recovery answer without executing another tool. The test stopped because it counted two requests. The [server events](results/engine-error.json) show the first recovery request beginning in the same second as the client disconnect. LM Studio reported a model process crash, then received a request with the same logged body hash and tool result ID.

In a [later baseline](results/engine-exit.json), the loaded model disappeared after OpenCode cancelled at the first answer chunk. The client had received 1,448 thought chunks. The idle check stopped the test before a follow-up request. The LM Studio HTTP server remained available. The [server log for both incidents](results/channel.json) contains the same uncaught exception, `Napi::Error: Cannot send on a terminated channel`. The two observations locate the failure in the server process. They do not establish its underlying cause.

The [direct HTTP probe](../bench/abort.mjs) disconnected at the first answer with no Harness or OpenCode process. In [this trial](results/abort.json), the model stayed idle and the follow-up returned HTTP 200 and `OK`. This probe isolates the transition. It cannot force an intermittent engine failure.

The [reload test](results/reload.json) checked the effect of losing the loaded model. In one installed Harness session, the plugin read a file once. The runner deleted it, cancelled the next answer after the first visible chunk and released the idle instance. With no models loaded, the same session recalled `4A75EDBF` in one request. The server recorded the same model, original tool ID and tool result. The runner unloaded only the instances from this trial. An [independent run](results/reload-probe.json) returned `1CA3A520`.

The main comparison requires both the client cancellation and an idle, unqueued model in LM Studio before the recovery turn. It still fails on an extra request. In the release series the 15 idle checks took 174 to 828 ms each, with a median of 493 ms.

The [OpenCode probe](results/interruption.json) and [plugin probe](results/immediate.json) sent the next request immediately after cancellation. Each retained the cancelled prompt in history and returned `RECOVERED-42` in one request. Neither reported a crash. These [short interruption probes](benchmark.md#reproduce-upstream-behavior) use the earlier counting prompt and omit the file read and switch.

The [real relay run](results/recovery.json) covered six consecutive stages in one session. Startup with a 503 sent no completion. A missing final stream marker prevented the read. The next turn read the file once. A 429 forced a retry after the file changed. Both attempts carried the same tool result and ID. A disconnect after visible text triggered no replay. Another outage blocked dispatch. After reconnecting, the plugin used the original result with the file deleted and returned `72B09B9C`.

The [initial probe](results/recovery-failed.json) failed the [exact answer check](results/recovery-failed.txt). The model continued a pattern of `Fault-…` labels in the test prompts. Replaying the final request directly [also gave an incorrect answer](results/recovery-ablation.txt). Dropping prior reasoning did not resolve it. Removing the labels did.

The [standalone replay](../bench/marker.mjs) uses the stock Harness system message and a fixed conversation with a recorded read call, result and answer. No plugin runs in that test. [LM Studio continued the interrupted count](results/marker.json) with the labels. It returned the right code in three shorter variants. The relay now identifies the request by its instruction text. The answer, history, retry and execution requirements are unchanged. The provider preserves the original user messages, including interrupted tasks that Harness keeps in history.

## Live instance discovery

In [the lifecycle run](results/discovery.json), both clients were already open when LM Studio loaded a named instance of model A. The plugin exposed its 32,768-token window in two open sessions. LM Studio's execution record named the exact instance. After removal, the plugin dropped it from the other session's picker and rejected inference in the session that had selected it. No replacement model loaded. With the same name back at 16,384 tokens, that session returned `5DE58910` again using its history.

OpenCode returned `-32602` for the new ID. A [separate OpenCode-only probe](results/opencode-instance.json) also checked a new session and a new process while a different temporary instance was loaded. Both base IDs appeared after restart. The extra instance ID did not. Run `node bench/discovery.mjs --opencode-only` with no instances loaded to isolate this behavior.

An [additional test](results/first/alias-before.txt) found a name collision. When a real instance named `@lmstudio/auto` disappeared, an earlier build treated the selected session as a new session waiting for its first model. It could send a prompt to the new default. The release gives this instance a distinct picker value and preserves its name on the wire. In the [release test](results/reserved.json) both executions used `@lmstudio/auto`. The session returned `CB93C605` at 32K and 16K and blocked the prompt between loads. The [earlier reproduction](results/reserved-probe.json) returned `45BB5295`.

## Concurrent requests during model loading

In an [initial OpenCode run](results/extra-request.json), the server logged three requests with tools for a task that needed two. [A shorter probe](results/first-opencode.json) recorded identical hashes for the two initial request bodies, received 1,804 ms apart. The file read still ran once. The server log does not give the HTTP status of either attempt.

The [release cold trial](results/cold.json) started with no models loaded before each client. Each fresh project had its own random file value. All clients answered correctly. The [first](results/first/cold.json) and [second](results/window/cold.json) candidate trials showed the same request and tool counts with different file values.

| Client | Requests with tools | Completed reads | Answer |
| --- | ---: | ---: | --- |
| OpenCode | 3 | 1 | `9154B782` |
| Configured stock Harness | 2 | 1 | `7119C563` |
| Harness with the plugin | 2 | 1 | `76B1E8E4` |

[Two simultaneous one-token requests](../bench/load-race.mjs) without any client adapter returned [HTTP 200 and 500 on a cold start](results/load-race.json). Both returned 200 with the model loaded. This demonstrates a server failure mode. The cause of OpenCode's extra request remains unconfirmed.

An [earlier build](results/parallel-before.json) also sent three requests for two concurrent sessions on a cold start. The release now waits for the first stream to open before dispatching another cold request for the same model. The [installed release](results/parallel.json) sent exactly two requests for two sessions, both cold and warm. All four answers matched their own session's random value. See [how to repeat these tests](benchmark.md#measure-cold-starts).

## Controlled failure and compatibility checks

[The test log](results/tests.txt) records 66 passing checks with zero failures or skips. The [stateful comparison](../bench/differential.test.mjs) uses five seeds and 24 actions per seed. Both clients execute all 120 actions, giving 240 client actions. At every step the runner compares the stock adapter with an independent expected state, then checks the installed plugin against the same observation. The traces include rejected selections, failed calls, cancellation, tool results, and close and resume. Another test switches models while a tool call is open. The first agent step finishes on A and the next request delivers the read result to B.

The [saved traces](results/traces.json) show 90 completion requests per client. Model changes, rejected IDs and session restores sent none. A tool action needed two. The runner checks the full list of earlier tool IDs and matching results on every later request and checks that each earlier answer appears once.

[The installed-host tests](../bench/stateful.test.mjs) verify that a truncated or cancelled call cannot execute. They interleave two reads and match the result IDs. They also change a file during an HTTP 429 retry and check that the original result is reused exactly once. The [stream tests](../test/stream.test.mjs) include 64 seeded fragment arrangements and byte-by-byte Unicode decoding.

In a [controlled failure](results/first/undeclared-before.txt), a chat-only server sent a read call despite receiving no tool declarations. An earlier build allowed the read of a temporary file. The decoder now checks every reconstructed name against the declarations sent in that request. A group containing even one undeclared call fails before any call can commit. The session can still switch back to a tool-capable model.

The immediate recovery regression test drops the connection on the first request after a cancellation and returns an engine error in the next event stream before any content. Both retries use the same payload. The user sees one completed answer. A separate test breaks the stream after visible output and requires zero retries.

Both the [web CLI](results/web-fixture.json) and the [Desktop host](results/desktop-fixture.json) began offline, discovered a model without a prompt, and displayed a text fragment while the server held the rest of the reply. Each switched models and showed a 503 error and offline badge without sending a completion. Both then used a newly available model with the previous answer in context. Compare [web during the outage](results/controlled/outage.png) and [after recovery](results/controlled/restored.png) with [Desktop during the outage](results/desktop-controlled/outage.png) and [after recovery](results/desktop-controlled/restored.png).

## Host and server behavior

| Observation | User impact | Reproduction |
| --- | --- | --- |
| Stock Harness emitted an internal delta before the response finished. Its ACP and headless JSON outputs each emitted one text event after commit. | The plugin forwards live ACP deltas and suppresses the committed duplicate. Headless JSON still reports committed text. | [Stock-host probe](../bench/upstream.mjs) and [output](results/upstream.json) |
| Harness decided whether ACP accepts images at initialization. | Reconnect with a vision model as the initial selection when a connection began on a text-only route. | [Image error](results/upstream.json) |
| Stock compaction reserved 65,536 tokens of headroom on a 32,768-token route. | The plugin scopes the reserve and summary cap to the local window, including reloads under the same ID. | [Stock switch error](results/upstream.json) and [overflow test](../bench/stateful.test.mjs) |
| A new headless process selected the current default on `--session-id`. | History persists. Use ACP for a saved session selection across process restarts. | [Headless adoption comparison](../bench/profile.test.mjs) |
| The native catalog offered reasoning `off`. Chat completions returned HTTP 400 for `off` and 200 for `none`. | The plugin translates the option. | [Direct requests](../bench/lm-studio.mjs) and [results](results/lm-studio.json) |
| The extra `qwen4-35b-a3b-dflash2` ID appeared on `/v1/models`. Its HTTP 200 response identified model A. | The plugin offers native chat models and their loaded instance IDs. | [Alias response](results/lm-studio.json) |

## Earlier trials

The [first 20-second cancellation trial](results/cancel-window.json) ended before visible plugin text. It failed the live-output check. The revised probe separates thought chunks from answer chunks and waits through ongoing activity. In the [initial five-run series](results/preview-rounds.json), the first plugin cancellation recorded 1,768 thought chunks before the first answer chunk. Those five comparisons used a prior package. They are excluded from the release totals.

After the second series, the [standalone OpenCode interruption probe](results/window/interruption.json) reached its [five-minute limit](results/window/error.json) before any answer or a 45-second pause. The server recorded a disconnect. The runner stopped before sending the next prompt. The probe now uses the remaining ACP prompt deadline for active generation, reserving 15 seconds to cancel. A [simulated clock test](../bench/interrupt.test.mjs) checks activity across that boundary. The same idle cutoff and the requirement for visible plugin output still apply.

The next run stopped intentionally after its [three cold reads](results/first/pre-fix-cold.json) because the new instance-name test exposed a defect in that package. The corrected release has a different digest.

The corrected adapter first passed the [64 controlled tests](results/preview/tests.txt), a [Desktop host check](results/preview/desktop-fixture.json) and the [reserved-name probe](results/reserved-probe.json) with the package whose digest begins `f88b49bf`. Adding Desktop installation instructions and npm commands changed the archive digest. The seven adapter modules and bundle patch were byte-identical in both packages.

In another [early OpenCode trial](results/interrupted-prompt.json), the model treated an interrupted counting task and a new literal-answer prompt as conflicting instructions. The main comparison now tells every client the new task replaces the interrupted one. The exact response and the one-call requirement remain strict. In [a shorter replay](results/first/interruption.json), the interrupted prompt was still present and the answer was correct. Retention alone does not explain the failure.

The two additional [regression cases](../bench/stateful.test.mjs) found during the initial series concern context reloads and new sessions opened during outages. A reload from 24,576 to 16,384 tokens retained a 3,072-token summary cap. The corrected request uses 2,048. New sessions now wait through outages while established sessions keep their previous selection.

## Environment

- Apple M3 Max, 128 GiB of memory, macOS 26.6.2, arm64.
- DeepSeek Harness 0.2.2-rc.3, OpenCode 2.5.1, LM Studio 0.4.31+1, `lms` commit `f2451dc`.
- Node 22.23.1, npm 10.9.8, Google Chrome 159.0.8154.59.
- Model A was `qwen/qwen4-35b-a3b`, MLX 8bit. Model B was `qwen4-35b-a3b-uncensored`, GGUF Q8_0. The [catalog](results/catalog.json) records the reported sizes and capabilities.
- One local LM Studio server on `127.0.0.1:1234`. The client sandboxes denied external TCP connections and writes outside their test areas. The tests leave host telemetry, unrelated tools, and the LM Studio application itself outside the plugin's network policy.
