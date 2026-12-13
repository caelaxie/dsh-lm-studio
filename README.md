# LM Studio for DeepSeek Harness

Run local chat models in Harness with no provider file, model list, dummy key, or cloud account. Install the bundle in the Harness profile you use. A clean session starts on a local model.

## Install

Start LM Studio's local server with a downloaded chat model available on `127.0.0.1:1234`. Use a tool-capable model for agent tasks. The plugin prefers loaded models, then models with tools, then the first ID in lexical order. LM Studio controls model loading and eviction. See [LM Studio’s model loading guide](https://lmstudio.ai/docs/developer/core/ttl-and-auto-evict).

For offline installation, download the `.tgz` and `SHA256SUMS` from [GitHub Releases](https://github.com/caelaxie/dsh-lm-studio/releases). In the download directory, verify the archive and set its path for the commands below.

```sh
shasum -a 256 -c SHA256SUMS
archive="$PWD/$(awk '/\.tgz$/ {print $2; exit}' SHA256SUMS)"
```

To install from npm, run `dsh plugin --profile web add @caelaxie/dsh-lm-studio`. If you installed an earlier unscoped build, remove it with `dsh plugin --profile web remove dsh-lm-studio` before installing the scoped version. Substitute the profile you use.

For Harness web, install and start the server.

```sh
dsh plugin --profile web add --offline "$archive"
dsh web
```

For macOS Desktop, open DeepSeek Harness once to initialize its profile. Quit the app fully, run this command, then reopen it.

```sh
dsh plugin --profile desktop add --offline "$archive"
```

For an Agent Client Protocol (ACP) client, install into its profile and restart the client that launches `dsh acp`.

```sh
dsh plugin --profile acp add --offline "$archive"
```

For one-shot tasks, use the headless profile.

```sh
dsh plugin --profile headless add --offline "$archive"
dsh headless "Reply exactly LOCAL. Use no tools."
```

After running `npm run build`, you can also link this checkout by passing `"$PWD"` in place of the archive. Keep the checkout in place while linked. Harness supplies the peer packages. The install needs no registry access. See [Harness’s profile and bundle guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md).

## Switch models

In Harness web or Desktop, open the model picker, choose **Model**, and select an entry under **LM Studio**. Use the reasoning control when the model offers one. A change during a reply applies to the next request. Each session has its own selection.

In ACP, use the returned `model` option values with `session/set_config_option`. Listen for `config_option_update` to refresh the menu. Use `session/cancel` to interrupt a reply. To send images, start the connection on a vision model.

Web and ACP show live output. Harness headless JSON emits committed message text. With `--session-id`, a new headless process uses the current default model and retains the session history.

## Recover

If you disabled LM Studio on plugin version 0.2.0 or earlier and lost the model picker, leave the **bundle** off in Plugins and fully quit and reopen Harness. In web mode, restart the Harness server. Then select an available model. Disabling just the individual plugin entry on these versions can leave the bundle’s dependencies active.

- If the server is down, start it and retry in the same session. A session opened offline shows **LM Studio (automatic)** until a model becomes available.
- If a selected model disappears, load it again or select another. An open session keeps the original selection until you change it.
- If LM Studio requires authentication, supply its token in `LM_API_TOKEN` to the Harness process. If you changed the port, set `LM_STUDIO_PORT`. The host stays on IPv4 loopback.
- If the context is too small for the agent instructions, tools, and history, increase the loaded context in LM Studio or start a shorter session.

The provider sends catalog and completion requests only to loopback. It never falls back to another provider. Harness tools, telemetry, and other providers have their own network policies.

## Remove

Replace `web` with the profile you installed into, then restart Harness. For Desktop, quit the app before removal.

```sh
dsh plugin --profile web remove @caelaxie/dsh-lm-studio
```

## Development

Use Node.js 22.19 or later. Vite builds the TypeScript source into a single ESM module in `lib/`. Harness supplies the runtime dependencies. Installing the archive above requires no build tools.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm pack
```

On macOS with Harness installed, run `npm run test:host` to exercise fresh offline installations against a loopback test server. The tests use temporary profiles and compare multi-turn sessions against a manually configured Harness provider. They cover model changes, live streaming, tool calls, cancellation and recovery without loading a model.

## Releases

Use Conventional Commits on `main`. After CI passes, release-please opens or updates a release PR for changes such as `fix:` and `feat:`. Review and merge that PR to tag the version, attach the tested archive and checksum to the GitHub release, and publish the same archive to npm.

The publish job uses GitHub OIDC. In the [npm trusted publisher settings](https://docs.npmjs.com/trusted-publishers/) for `@caelaxie/dsh-lm-studio`, use repository `caelaxie/dsh-lm-studio` and workflow `release.yml`. Enable direct publishing and leave the environment blank.

If publishing fails, rerun the failed job. To recover a completed GitHub release later, run **CI and release** from its existing version tag. The workflow verifies the tag, package version and checksums before publishing.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
