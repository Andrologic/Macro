# Macro

<p align="center">
  <img src="public/logo.svg" alt="Macro logo" width="96" />
</p>

<p align="center">
  <strong>Design, run, and supervise AgSDL agent systems on your desktop.</strong>
</p>

<p align="center">
  <a href="https://macro.andrologic.ai">Website</a>
  |
  <a href="https://github.com/Andrologic/Macro/releases/latest"><strong>Download the latest release</strong></a>
  |
  <a href="INSTALL.md">Install from source</a>
  |
  <a href="CHANGELOG.md">Changelog</a>
  |
  <a href="SUPPORT.md">Support</a>
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/github/license/Andrologic/Macro" />
  <img alt="Latest release" src="https://img.shields.io/github/v/release/Andrologic/Macro?include_prereleases" />
  <img alt="Built with Tauri" src="https://img.shields.io/badge/built%20with-Tauri-24c8db" />
</p>

Macro stores your systems in a local library and runs saved versions with
Argentic. A version gives you a fixed starting point for a run while you
continue editing the draft.

**Which build are you using?** The walkthrough below describes the source
tree after [v0.1.8](https://github.com/Andrologic/Macro/releases/tag/v0.1.8).
For the published software development workflow, see the
[versioned README](https://github.com/Andrologic/Macro/blob/v0.1.8/README.md).
The [changelog](CHANGELOG.md) separates merged changes from releases.

## Run your first system from source

1. Follow the [build instructions](INSTALL.md). In **Architect**, open a
   project and describe a system in the conversation. Inspect its Flow and
   resources, then save a numbered version.
2. Open the launcher from **Architect** or **Operate**. Select the version,
   check its inputs and working directory, then launch it. Operate also
   supports local schedules.
3. In **Operate**, follow the run and answer requests from agents. To try
   a different design, edit the draft and save another version. Adapting a
   saved version creates a separate system with a link to its origin.

Use **Chat** for independent conversations. Choose files and tools for the
conversation. Reading a URL requires Web Fetch to be enabled globally.

See the [first system guide](docs/user-guide/getting-started.md) for a worked
example and the [roadmap](docs/roadmap.md) for future plans.

## Get Macro

Start with the latest published release:

[Download the latest Macro release](https://github.com/Andrologic/Macro/releases/latest)

For source builds, platform requirements, provider notes, and validation
commands, read [INSTALL.md](INSTALL.md).

## Documentation

Start with the [documentation hub](docs/README.md):

- [User guide](docs/user-guide/README.md), including a
  [first AgSDL system walkthrough](docs/user-guide/getting-started.md).
- [Agent documentation](docs/agents/README.md), including the
  [execution and verification protocol](docs/agents/getting-started.md).

These practical guides are currently written in French. Installation,
contribution, and technical references remain available below.

- [INSTALL.md](INSTALL.md) - install Macro or build it from source.
- [DEVELOPMENT.md](DEVELOPMENT.md) - local development, scripts, environment
  variables, and validation commands.
- [docs/macos-pilot-qa-signing.md](docs/macos-pilot-qa-signing.md) - isolated
  Pilot QA app builds and stable local macOS signing.
- [RELEASES.md](RELEASES.md) - versioning and the multiplatform release
  process.
- [HEADLESS.md](HEADLESS.md) - internal experimental notes for a possible future remote runtime.
- [docs/configuration.md](docs/configuration.md) - JSON configuration files,
  scopes, schemas, agent tools, skills, and security rules.
- [Native Codex for AgSDL](docs/agsdl-codex-native.md) - private profile setup,
  tool policy, continuity, and qualification limits.
- [Connect reader authority](docs/macro-pilot/connect-reader-authority.md) - bounded
  read authority, synthetic checks, and the native lifecycle limitation.
- [CONTRIBUTING.md](CONTRIBUTING.md) - contribution guidelines.
- [SECURITY.md](SECURITY.md) - security reporting and security model notes.
- [SUPPORT.md](SUPPORT.md) - supported workflows for the current release line.
- [CHANGELOG.md](CHANGELOG.md) - release history.

Product and architecture reference documents live in [docs/](docs/).

## Acknowledgements

Macro draws inspiration from [T3 Code](https://github.com/pingdotgg/t3code),
[OpenAI Codex](https://github.com/openai/codex),
[OpenCode](https://github.com/anomalyco/opencode),
[Pi](https://github.com/earendil-works/pi), and
[Oh My Pi](https://github.com/can1357/oh-my-pi). It also incorporates adapted
code from T3 Code and OpenAI Codex. We thank their contributors.

## License

Macro is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE).

You may use the software for free. If you modify Macro, redistribute it, or use
a modified version to provide a network service, the corresponding source code
must be made available under the same license.
