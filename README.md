<!-- markdownlint-disable-file MD033 MD024 -->
<div align="center">

# [e-Mobility charging stations simulator](https://github.com/sap/e-mobility-charging-stations-simulator)

</div>

<div align="center">

[![GitHub Clones](https://img.shields.io/endpoint?url=https://gist.githubusercontent.com/jerome-benoit/c7c669b881d5b27dc0b44a639504ff93/raw/clone.json&logo=github)](https://github.com/SAP/e-mobility-charging-stations-simulator/graphs/traffic)
[![GitHub commit activity (main)](https://img.shields.io/github/commit-activity/m/SAP/e-mobility-charging-stations-simulator/main?color=brightgreen&logo=github)](https://github.com/SAP/e-mobility-charging-stations-simulator/graphs/commit-activity)
[![CI workflow](https://github.com/SAP/e-mobility-charging-stations-simulator/actions/workflows/ci.yml/badge.svg)](https://github.com/SAP/e-mobility-charging-stations-simulator/actions/workflows/ci.yml)
[![REUSE status](https://api.reuse.software/badge/github.com/SAP/e-mobility-charging-stations-simulator)](https://api.reuse.software/info/github.com/SAP/e-mobility-charging-stations-simulator)
[![neostandard Javascript Code Style](<https://badgen.net/static/code style/neostandard/green>)](https://github.com/neostandard/neostandard)

</div>

Simple [node.js](https://nodejs.org/) software to simulate and scale a set of charging stations based on the OCPP-J protocol as part of [SAP e-Mobility](https://www.sap.com/products/scm/e-mobility.html) solution.

## Table of contents

- [Installation](#installation)
  - [Prerequisites](#prerequisites)
    - [Windows](#windows)
    - [macOS](#macos)
    - [GNU/Linux](#gnulinux)
  - [Development prerequisites (optional)](#development-prerequisites-optional)
    - [Unix](#unix)
    - [Windows](#windows-1)
  - [Branching model](#branching-model)
  - [Dependencies](#dependencies)
- [Initial configuration](#initial-configuration)
- [Start simulator](#start-simulator)
- [Start Web UI](#start-web-ui)
- [Start CLI](#start-cli)
- [Configuration files syntax](#configuration-files-syntax)
  - [Charging stations simulator configuration](#charging-stations-simulator-configuration)
  - [Charging station template configuration](#charging-station-template-configuration)
  - [Charging station configuration](#charging-station-configuration)
- [Docker](#docker)
- [OCPP-J commands supported](#ocpp-j-commands-supported)
  - [Version 1.6](#version-16)
  - [Version 2.0.x](#version-20x)
- [OCPP-J standard parameters supported](#ocpp-j-standard-parameters-supported)
  - [Version 1.6](#version-16-1)
  - [Version 2.0.x](#version-20x-1)
- [UI Protocol](#ui-protocol)
  - [MCP Protocol](#mcp-protocol-model-context-protocol)
  - [WebSocket Protocol](#websocket-protocol)
  - [HTTP Protocol (deprecated)](#http-protocol-deprecated)
- [Support, Feedback, Contributing](#support-feedback-contributing)
- [Code of Conduct](#code-of-conduct)
- [Licensing](#licensing)

## Installation

### Prerequisites

Install the [node.js](https://nodejs.org/) current LTS or superior version runtime environment:

#### Windows

- [Chocolatey](https://chocolatey.org/):

```powershell
choco install -y nodejs
```

#### macOS

- [Homebrew](https://brew.sh/):

```shell
brew install node
```

#### GNU/Linux

- [NodeSource](https://github.com/nodesource/distributions) node.js binary distributions for all supported versions.

### Development prerequisites (optional)

Install [mise](https://mise.jdx.dev/) for managing automatically the node.js runtime and package manager version:

#### Unix

```shell
curl -fsSL https://mise.run | sh
```

#### Windows

```powershell
winget install jdx.mise
```

Then [activate mise](https://mise.jdx.dev/getting-started.html#activate-mise) in your shell and run `mise install` from the repository root to install the development tools.

### Branching model

The `main` branch is the default development branch.  
The `vX` branches are the maintenance branches for the corresponding major version `X`.  
The `vX.Y` branches are the maintenance branches for the corresponding major and minor version `X.Y`.

### Dependencies

From the repository root, enable Corepack and install the pnpm version declared in `package.json` if [mise](https://mise.jdx.dev/) is not installed and configured. If Corepack is not available, install it with `npm install --global corepack` first.

```shell
corepack enable
corepack install
```

In the repository root, run the following command:

```shell
pnpm install
```

## Initial configuration

Copy the configuration template file [src/assets/config-template.json](./src/assets/config-template.json) to [src/assets/config.json](./src/assets/config.json).  
Copy the RFID tags template file [src/assets/idtags-template.json](./src/assets/idtags-template.json) to [src/assets/idtags.json](./src/assets/idtags.json).

Tweak them to your needs by following the section [configuration files syntax](#configuration-files-syntax): OCPP server supervision URL(s), charging station templates, etc.

## Start simulator

```shell
pnpm start
```

## Start Web UI

See Web UI [README.md](./ui/web/README.md) for more information.

## Start CLI

See CLI [README.md](./ui/cli/README.md) for more information.

## Configuration files syntax

All configuration files are using the JSON standard syntax.

**Configuration files locations**:

`<assets-dir>` is `dist/assets` in production and `src/assets` in development. Setting `EVSE_ASSETS_DIR` replaces the entire assets root, using an absolute path or a path relative to the working directory.

Before starting the simulator with `EVSE_ASSETS_DIR`, populate the selected directory with the required assets, including `station-templates/` and the complete `json-schemas/ocpp/` tree.

- charging stations simulator configuration: `<assets-dir>/config.json`;
- charging station configuration templates: `<assets-dir>/station-templates`;
- charging station configurations: `<assets-dir>/configurations`;
- charging station RFID tags lists: `<assets-dir>`.

A charging stations simulator configuration template is available at [src/assets/config-template.json](./src/assets/config-template.json).

RFID tags lists are read from the `<assets-dir>` root, using each station template's `idTagsFile` value. A template file is available at [src/assets/idtags-template.json](./src/assets/idtags-template.json).

**Configuration files hierarchy and priority**:

1. charging station configuration: `<assets-dir>/configurations`;
2. charging station configuration template: `<assets-dir>/station-templates`;
3. charging stations simulator configuration: `<assets-dir>/config.json`.

The charging stations simulator has an automatic configuration files reload feature at change for:

- charging stations simulator configuration;
- charging station configuration templates;
- charging station authorization RFID tags lists.

Without `EVSE_ASSETS_DIR`, edit configuration files in [src/assets](./src/assets). In production, the source-managed content of [dist/assets](./dist/assets) is rebuilt by `pnpm build` from `src/assets` and is never edited by hand. In development (`pnpm start:dev`), the simulator reads and reloads these source files directly (no build step). With `EVSE_ASSETS_DIR`, edit the files in the selected assets directory instead.

The `<assets-dir>/configurations` subdirectory is created by the runtime when persistence is first used to persist charging station configurations, OCPP 2.0 certificates, and the simulator state. `pnpm build` neither cleans nor copies it, so it persists across builds.

### Charging stations simulator configuration

**`<assets-dir>/config.json`**:

| Key                        | Value(s)                                     | Default Value                                                                                                                                                                                                                                                                                                                        | Value type                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| $schemaVersion             | 2                                            | 2                                                                                                                                                                                                                                                                                                                                    | integer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Configuration schema version. Set to 2. Files without this field are migrated from v0; deprecated keys are remapped on every load.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| supervisionUrls            |                                              | []                                                                                                                                                                                                                                                                                                                                   | string \| string[]                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | string or strings array containing global connection URIs to OCPP-J servers (`ws://`, `wss://`, `http://`, `https://` or `ws+unix://`; no `#` fragment or `?` query, since the charging station identity is appended to the URL; a `ws+unix://` URL separates the socket path from the request path with one `:`, e.g. `ws+unix:///path/to/socket.sock:/OCPP16`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| supervisionUrlDistribution | round-robin/random/charging-station-affinity | charging-station-affinity                                                                                                                                                                                                                                                                                                            | string                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | supervision urls distribution policy to simulated charging stations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| log                        |                                              | {<br />"enabled": true,<br />"file": "logs/combined.log",<br />"errorFile": "logs/error.log",<br />"statisticsInterval": 60,<br />"level": "info",<br />"console": false,<br />"format": "simple",<br />"rotate": true<br />}                                                                                                        | {<br />enabled?: boolean;<br />file?: string;<br />errorFile?: string;<br />statisticsInterval?: number;<br />level?: string;<br />console?: boolean;<br />format?: string;<br />rotate?: boolean;<br />maxFiles?: string \| number;<br />maxSize?: string \| number;<br />}                                                                                                                                                                                                                                                                                                                                                                            | Log configuration section:<br />- _enabled_: enable logging<br />- _file_: log file relative path<br />- _errorFile_: error log file relative path<br />- _statisticsInterval_: seconds between charging stations statistics output in the logs<br />- _level_: error/warn/info/http/verbose/debug/silly [winston](https://github.com/winstonjs/winston) logging level (the syslog names emerg/alert/crit/warning/notice are accepted and mapped to error/error/error/warn/info)</br >- _console_: output logs on the console<br />- _format_: [winston](https://github.com/winstonjs/winston) log format<br />- _rotate_: enable daily log files rotation<br />- _maxFiles_: maximum number of log files: https://github.com/winstonjs/winston-daily-rotate-file#options<br />- _maxSize_: maximum size of log files in bytes, or units of kb, mb, and gb: https://github.com/winstonjs/winston-daily-rotate-file#options                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| worker                     |                                              | {<br />"processType": "workerSet",<br />"startDelay": 500,<br />"elementAddDelay": 0,<br />"elementsPerWorker": 'auto',<br />"poolMinSize": max(1, floor(cpus / 2)),<br />"poolMaxSize": max(min, round(cpus * 1.5))<br />}                                                                                                          | {<br />processType?: WorkerProcessType;<br />startDelay?: number;<br />elementAddDelay?: number;<br />elementsPerWorker?: number \| 'auto' \| 'all';<br />poolMinSize?: number;<br />poolMaxSize?: number;<br />resourceLimits?: ResourceLimits;<br />}                                                                                                                                                                                                                                                                                                                                                                                                 | Worker configuration section:<br />- _processType_: worker threads process type (`workerSet`/`fixedPool`/`dynamicPool`)<br />- _startDelay_: milliseconds to wait at worker threads startup (only for `workerSet` worker threads process type)<br />- _elementAddDelay_: milliseconds to wait between charging station add<br />- _elementsPerWorker_: number of charging stations per worker threads for the `workerSet` process type (`auto` means (number of stations) / (number of CPUs) \* 1.5 if (number of stations) > (number of CPUs), otherwise 1; `all` means a unique worker runs all stations configured at startup; stations added at runtime are distributed under the same capacity — with none configured at startup that capacity is 1, so each added station gets its own worker)<br />- _poolMinSize_: worker threads pool minimum number of threads, only used by `dynamicPool` (derived from `poolMaxSize` or the CPU-based default when omitted; rejected when it cannot be derived)</br >- _poolMaxSize_: worker threads pool maximum number of threads (only used by `dynamicPool` and `fixedPool`)<br />- _resourceLimits_: worker threads [resource limits](https://nodejs.org/api/worker_threads.html#new-workerfilename-options) object option                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| uiServer                   |                                              | {<br />"enabled": false,<br />"type": "ws",<br />"version": "1.1",<br />"accessPolicy": {<br />"requireTlsForNonLoopback": true,<br />"trustedProxies": [],<br />"allowLoopbackProxy": false,<br />"allowedHosts": [],<br />"allowedOrigins": []<br />},<br />"options": {<br />"host": "localhost",<br />"port": 8080<br />}<br />} | {<br />enabled?: boolean;<br />type?: ApplicationProtocol;<br />version?: ApplicationProtocolVersion;<br />accessPolicy?: {<br />requireTlsForNonLoopback?: boolean;<br />trustedProxies?: string[];<br />allowLoopbackProxy?: boolean;<br />allowedHosts?: string[];<br />allowedOrigins?: string[];<br />};<br />options?: ServerOptions;<br />authentication?: {<br />enabled: boolean;<br />type: AuthenticationType;<br />username?: string;<br />password?: string;<br />};<br />metrics?: {<br />enabled?: boolean;<br />softSampleCap?: number;<br />};<br />securityHeaders?: {<br />strictTransportSecurity?: string \| false;<br />};<br />} | UI server configuration section:<br />- _enabled_: enable UI server<br />- _type_: 'ws', 'mcp' or 'http' (deprecated)<br />- _version_: HTTP version '1.1' or '2.0' (ws and mcp transports only support '1.1')<br />- _accessPolicy_: gateway access policy. Loopback request sources are allowed in plaintext; non-loopback sources require TLS termination by a reverse proxy:<br />&nbsp;&nbsp;- _requireTlsForNonLoopback_: reject non-loopback plaintext requests; the check honors `X-Forwarded-Proto` or `Forwarded: proto=` from a trusted proxy, non-loopback requests without forwarded protocol headers are denied as `tls-required`<br />&nbsp;&nbsp;- _trustedProxies_: IPv4 or IPv6 literals of the immediate reverse proxies whose forwarded headers are honored (hostnames and CIDR ranges are not accepted; only single-hop forwarded chains are honored); a compromised entry can bypass per-client rate limiting by varying `X-Forwarded-For`<br />&nbsp;&nbsp;- _allowLoopbackProxy_: accept forwarded headers when the immediate peer is loopback AND listed in _trustedProxies_ (e.g. `['127.0.0.1', '::1']`)<br />&nbsp;&nbsp;- _allowedHosts_: explicit Host header allowlist; mitigates DNS rebinding when the UI server is exposed through a browser-facing host<br />&nbsp;&nbsp;- _allowedOrigins_: explicit Origin header allowlist; when empty, the request Origin's URL hostname falls back to matching against _allowedHosts_<br />- _options_: node.js net module [listen options](https://nodejs.org/api/net.html#serverlistenoptions-callback)<br />- _authentication_: authentication type configuration section<br />- _metrics_: opt-in Prometheus `/metrics` endpoint (served on the configured `uiServer.type` listener — `http`, `ws` or `mcp`):<br />&nbsp;&nbsp;- _enabled_: enable the `/metrics` endpoint<br />&nbsp;&nbsp;- _softSampleCap_: soft cardinality cap above which a single warn is logged per scrape (default 5000)<br />- _securityHeaders_: opt-in security response headers emitted on every UI-server HTTP response path served over secure transport, across the `http`, `ws` and `mcp` transports (denials, WebSocket upgrade rejections, `http` success responses and the `/metrics` endpoint), except MCP JSON-RPC success bodies (written by the MCP SDK transport); absent by default so the default response behavior is unchanged:<br />&nbsp;&nbsp;- _strictTransportSecurity_: `Strict-Transport-Security` (HSTS) header value, emitted verbatim (and unvalidated) when set to a non-empty string; `false` (default) or an empty string omits the header. Emission is gated on secure transport — direct TLS or a trusted-proxy-forwarded `https`/`wss` protocol — per [RFC 6797](https://www.rfc-editor.org/rfc/rfc6797) §7.2 (HSTS must not be sent over non-secure transport), so it is omitted over plaintext (e.g. loopback development). Recommended production value behind a TLS-terminating reverse proxy or native TLS: `"max-age=31536000; includeSubDomains"`. Caution: `includeSubDomains` extends the policy to every subdomain of the served host and `preload` (with submission to hstspreload.org) is effectively irreversible (removal propagates through browser preload lists over ~6–12 months); only use `includeSubDomains`/`preload` on a dedicated hostname you fully control, never on a shared host (including `localhost`) |
| performanceStorage         |                                              | {<br />"enabled": true,<br />"type": "none",<br />}                                                                                                                                                                                                                                                                                  | {<br />enabled?: boolean;<br />type?: string;<br />uri?: string;<br />}                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Performance storage configuration section:<br />- _enabled_: enable performance storage<br />- _type_: 'jsonfile', 'mongodb' or 'none'<br />- _uri_: storage URI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| stationTemplateUrls        |                                              | {}[]                                                                                                                                                                                                                                                                                                                                 | {<br />file: string;<br />numberOfStations: number;<br />provisionedNumberOfStations?: number;<br />}[]                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | array of charging station templates URIs configuration section:<br />- _file_: charging station configuration template file relative path<br />- _numberOfStations_: template number of stations at startup<br />- _provisionedNumberOfStations_: template provisioned number of stations after startup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| persistState               | true/false                                   | true                                                                                                                                                                                                                                                                                                                                 | boolean                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | persist the simulator stopped state to `<assets-dir>/configurations/.simulator-state.json`. On the next process startup, if the simulator was stopped via the UI procedure `stopSimulator`, charging stations are not auto-spawned and the user can recover via the `startSimulator` procedure. Signal-driven shutdowns (SIGINT/SIGTERM/SIGQUIT) and configuration-reload restarts do not modify the persisted state. The feature requires `uiServer.enabled` to be `true`; otherwise it is silently ignored (no recovery channel without UI). Set the environment variable `SIMULATOR_COLD_START` to a truthy value (case-insensitive `true` or `1`, optionally surrounded by whitespace) for one run to ignore the persisted state and force a cold start. UI-added charging stations beyond `numberOfStations` are not auto-respawned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

#### Worker process model

- **workerSet**:
  Worker set executing each a fixed number (elementsPerWorker) of simulated charging stations from the total

- **fixedPool**:
  Fixedly sized worker pool executing a fixed total number of simulated charging stations

- **dynamicPool** (experimental):
  Dynamically sized worker pool executing a fixed total number of simulated charging stations

`poolMinSize` and `poolMaxSize` are only relevant to pool-based process types:

- **workerSet** ignores both bounds.
- **fixedPool** consumes only `poolMaxSize`; `poolMinSize` is ignored.
- **dynamicPool** requires both bounds with `poolMinSize < poolMaxSize`. When exactly one bound is omitted, validation derives the other from the configured bound and the CPU-based default — `poolMaxSize = max(DEFAULT_POOL_MAX_SIZE, poolMinSize + 1)` from the minimum, `poolMinSize = min(DEFAULT_POOL_MIN_SIZE, poolMaxSize - 1)` from the maximum. When both are omitted, validation leaves them absent and the CPU-based defaults apply later during runtime defaulting. A maximum of 1 cannot produce a positive minimum below the maximum, a minimum at the safe-integer ceiling (`Number.MAX_SAFE_INTEGER`, for which no strictly larger safe integer exists) cannot be raised to a valid maximum, and an explicit pair with `poolMinSize >= poolMaxSize` is rejected with a structured configuration error.

### Charging station template configuration

**`<assets-dir>/station-templates/<name>.json`**:

| Key                                                  | Value(s)      | Default Value                                                                                                                      | Value type                                                                                                                                                                    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| supervisionUrls                                      |               | []                                                                                                                                 | string \| string[]                                                                                                                                                            | string or strings array of OCPP-J server endpoints used for supervision. Each value must be a supervision URL the transport can dial: `ws:`, `wss:`, `http:`, `https:` or `ws+unix:` scheme, no query string or fragment (shared supervision endpoint policy)                                                                                                                                                                                                                                                                                                 |
| supervisionUser                                      |               | undefined                                                                                                                          | string                                                                                                                                                                        | basic HTTP authentication user to OCPP-J server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| supervisionPassword                                  |               | undefined                                                                                                                          | string                                                                                                                                                                        | basic HTTP authentication password to OCPP-J server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| supervisionUrlOcppConfiguration                      | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | enable supervision URL configuration via a vendor OCPP parameter key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| supervisionUrlOcppKey                                |               | 'ConnectionUrl'                                                                                                                    | string                                                                                                                                                                        | the vendor string that will be used as a vendor OCPP parameter key to set the supervision URL. The seeded value of the first matching entry must satisfy the shared supervision endpoint policy at template load; empty values are ignored by the consumer                                                                                                                                                                                                                                                                                                    |
| autoStart                                            | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable automatic start of added charging station from template                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ocppVersion                                          | 1.6/2.0/2.0.1 | 1.6                                                                                                                                | string                                                                                                                                                                        | OCPP version                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ocppProtocol                                         | json          | json                                                                                                                               | string                                                                                                                                                                        | OCPP protocol                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ocppStrictCompliance                                 | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable strict adherence to the OCPP version and protocol specifications with OCPP commands PDU validation against [OCA](https://www.openchargealliance.org/) JSON schemas                                                                                                                                                                                                                                                                                                                                                                                     |
| ocppPersistentConfiguration                          | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable persistent OCPP parameters storage by charging stations 'hashId'. The persistency is ensured by the charging stations configuration files in `<assets-dir>/configurations`                                                                                                                                                                                                                                                                                                                                                                             |
| stationInfoPersistentConfiguration                   | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable persistent station information and specifications storage by charging stations 'hashId'. The persistency is ensured by the charging stations configuration files in `<assets-dir>/configurations`                                                                                                                                                                                                                                                                                                                                                      |
| automaticTransactionGeneratorPersistentConfiguration | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable persistent automatic transaction generator configuration storage by charging stations 'hashId'. The persistency is ensured by the charging stations configuration files in `<assets-dir>/configurations`                                                                                                                                                                                                                                                                                                                                               |
| wsOptions                                            |               | {}                                                                                                                                 | ClientOptions & ClientRequestArgs                                                                                                                                             | [ws](https://github.com/websockets/ws) and node.js [http](https://nodejs.org/api/http.html) clients options intersection                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| idTagsFile                                           |               | undefined                                                                                                                          | string                                                                                                                                                                        | RFID tags list file name, at the root of the `<assets-dir>` directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| iccid                                                |               | undefined                                                                                                                          | string                                                                                                                                                                        | SIM card ICCID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| imsi                                                 |               | undefined                                                                                                                          | string                                                                                                                                                                        | SIM card IMSI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| baseName                                             |               | undefined                                                                                                                          | string                                                                                                                                                                        | base name to build charging stations id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| nameSuffix                                           |               | undefined                                                                                                                          | string                                                                                                                                                                        | name suffix to build charging stations id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| fixedName                                            | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | use the 'baseName' as the charging stations unique name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| chargePointModel                                     |               | undefined                                                                                                                          | string                                                                                                                                                                        | charging stations model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| chargePointVendor                                    |               | undefined                                                                                                                          | string                                                                                                                                                                        | charging stations vendor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| chargePointSerialNumberPrefix                        |               | undefined                                                                                                                          | string                                                                                                                                                                        | charge point serial number prefix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| chargeBoxSerialNumberPrefix                          |               | undefined                                                                                                                          | string                                                                                                                                                                        | charge box serial number prefix (deprecated since OCPP 1.6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| meterSerialNumberPrefix                              |               | undefined                                                                                                                          | string                                                                                                                                                                        | meter serial number prefix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| meterType                                            |               | undefined                                                                                                                          | string                                                                                                                                                                        | meter type                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| firmwareVersionPattern                               |               | Semantic versioning regular expression: https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string | string                                                                                                                                                                        | charging stations firmware version pattern                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| firmwareVersion                                      |               | undefined                                                                                                                          | string                                                                                                                                                                        | charging stations firmware version                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| power                                                |               |                                                                                                                                    | float \| float[]                                                                                                                                                              | charging stations maximum power value(s)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| powerSharedByConnectors                              | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | charging stations power shared by its connectors. When true, any single connector can draw up to the full station power; when false, each connector is allocated an equal share                                                                                                                                                                                                                                                                                                                                                                               |
| powerUnit                                            | W/kW          | W                                                                                                                                  | string                                                                                                                                                                        | charging stations power unit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| currentOutType                                       | AC/DC         | AC                                                                                                                                 | string                                                                                                                                                                        | charging stations current out type                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| conversionEfficiency                                 | (0, 1]        | 1                                                                                                                                  | float                                                                                                                                                                         | charging stations AC input to DC output power conversion efficiency, applied to the available charging power on DC stations only (currentOutType DC); leaves maximumPower and maximumAmperage unchanged                                                                                                                                                                                                                                                                                                                                                       |
| voltageOut                                           |               | AC:230/DC:400                                                                                                                      | integer                                                                                                                                                                       | charging stations voltage out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| numberOfPhases                                       | 0/1/3         | AC:3/DC:0                                                                                                                          | integer                                                                                                                                                                       | charging stations number of phase(s)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| numberOfConnectors                                   |               |                                                                                                                                    | integer \| integer[]                                                                                                                                                          | charging stations number of connector(s)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| useConnectorId0                                      | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | use connector id 0 definition from the charging station configuration template                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| randomConnectors                                     | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | randomize runtime connector id affectation from the connector id definition in charging station configuration template                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| resetTime                                            |               | 60                                                                                                                                 | integer                                                                                                                                                                       | seconds to wait before the charging stations come back at reset                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| autoRegister                                         | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | set charging stations as registered at boot notification for testing purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| autoReconnectMaxRetries                              |               | -1 (unlimited)                                                                                                                     | integer                                                                                                                                                                       | connection retries to the OCPP-J server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| reconnectExponentialDelay                            | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | connection delay retry to the OCPP-J server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| registrationMaxRetries                               |               | -1 (unlimited)                                                                                                                     | integer                                                                                                                                                                       | charging stations boot notification retries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| amperageLimitationOcppKey                            |               | undefined                                                                                                                          | string                                                                                                                                                                        | charging stations OCPP parameter key used to set the amperage limit, per phase for each connector on AC and global for DC                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| amperageLimitationUnit                               | A/cA/dA/mA    | A                                                                                                                                  | string                                                                                                                                                                        | charging stations amperage limit unit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| enableStatistics                                     | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | enable charging stations statistics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| remoteAuthorization                                  | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable RFID tags remote authorization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| forceTransactionOnInvalidIdToken                     | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | continue station-initiated transactions when CSMS rejects the IdToken (`idTagInfo.status` ≠ Accepted in 1.6; `idTokenInfo.status` ≠ Accepted on `eventType=Started` in 2.0.1; mid-tx revocation on `Updated`/`Ended` still tears down). Non-spec-compliant when true (violates OCPP 2.0.1 E05.FR.09 / E05.FR.10 / E06.FR.04); independent of `ocppStrictCompliance`; distinct from OCPP variables `StopTransactionOnInvalidId` / `StopTxOnInvalidId` (mid-tx stop control)                                                                                    |
| beginEndMeterValues                                  | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | enable Transaction.{Begin,End} MeterValues                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| outOfOrderEndMeterValues                             | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | send Transaction.End MeterValues out of order. Need to relax OCPP specifications strict compliance ('ocppStrictCompliance' parameter)                                                                                                                                                                                                                                                                                                                                                                                                                         |
| meteringPerTransaction                               | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable metering history on a per transaction basis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| transactionDataMeterValues                           | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | enable transaction data MeterValues at stop transaction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| stopTransactionsOnStopped                            | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable stop transactions on charging station stop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| postTransactionDelay                                 | ≥ 0           | 0                                                                                                                                  | integer                                                                                                                                                                       | seconds to wait after transaction stop before transitioning connector to Available. Simulates cable-unplug delay. In OCPP 1.6 the connector stays in Finishing state; in OCPP 2.0.x it stays Occupied. 0 = immediate Available (default behavior)                                                                                                                                                                                                                                                                                                             |
| mainVoltageMeterValues                               | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | include charging stations main voltage MeterValues on three-phase charging stations                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| phaseLineToLineVoltageMeterValues                    | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | include charging stations line-to-line voltage MeterValues on three-phase charging stations                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| customValueLimitationMeterValues                     | true/false    | true                                                                                                                               | boolean                                                                                                                                                                       | enable limitation on custom fluctuated value in MeterValues                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| coherentMeterValues                                  | true/false    | false                                                                                                                              | boolean                                                                                                                                                                       | enable physics-based coherent MeterValues generation. When `true`, emitted voltage, current, power, imported-energy register, and SoC are derived from a single physics chain. INV-1 is `P = V·I·phases` for AC and `P = V·I` for DC; INV-2 is monotone non-decreasing SoC; INV-3 is `ΔE = P·Δt/3.6e6` with a non-decreasing energy register. `ΔE` is an internal per-sample intermediate, not an emitted measurand. Requires `evProfilesFile` to be set; falls back to the default random/fixed generation with a warning if the file is absent or malformed |
| evProfilesFile                                       |               | undefined                                                                                                                          | string                                                                                                                                                                        | EV profile file name, at the root of the `<assets-dir>` directory. Consumed only when `coherentMeterValues` is `true`. See [EV profile file format](#ev-profile-file-format)                                                                                                                                                                                                                                                                                                                                                                                  |
| randomSeed                                           |               | undefined (derived from `hashId` via FNV-1a)                                                                                       | integer                                                                                                                                                                       | optional 32-bit unsigned integer seed for the coherent MeterValues PRNG. When set, identical `(randomSeed, transactionId)` inputs produce identical PRNG streams (and therefore identical per-measurand noise sequences); emitted energy and SoC additionally depend on `intervalMs` and elapsed session time. When absent, the seed is derived deterministically from the station `hashId`. Ignored when `coherentMeterValues` is `false` or absent                                                                                                          |
| firmwareUpgrade                                      |               | {<br />"versionUpgrade": {<br />"step": 1<br />},<br />"reset": true<br />}                                                        | {<br />versionUpgrade?: {<br />patternGroup?: number;<br />step?: number;<br />};<br />reset?: boolean;<br />failureStatus?: 'DownloadFailed' \| 'InstallationFailed';<br />} | Configuration section for simulating firmware upgrade support.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| commandsSupport                                      |               | {<br />"incomingCommands": {},<br />"outgoingCommands": {}<br />}                                                                  | {<br /> incomingCommands: Record<IncomingRequestCommand, boolean>;<br />outgoingCommands?: Record<RequestCommand, boolean>;<br />}                                            | Configuration section for OCPP commands support. Empty section or subsections means all implemented OCPP commands are supported                                                                                                                                                                                                                                                                                                                                                                                                                               |
| messageTriggerSupport                                |               | {}                                                                                                                                 | Record<MessageTrigger, boolean>                                                                                                                                               | Configuration section for OCPP commands trigger support. Empty section means all implemented OCPP trigger commands are supported                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Configuration                                        |               |                                                                                                                                    | ChargingStationOcppConfiguration                                                                                                                                              | charging stations OCPP parameters configuration section                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| AutomaticTransactionGenerator                        |               |                                                                                                                                    | AutomaticTransactionGeneratorConfiguration                                                                                                                                    | charging stations ATG configuration section                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Connectors                                           |               |                                                                                                                                    | Record<string, ConnectorStatus>                                                                                                                                               | charging stations connectors configuration section                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Evses                                                |               |                                                                                                                                    | Record<string, EvseTemplate>                                                                                                                                                  | charging stations EVSEs configuration section                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

#### Configuration section syntax example

```json
  "Configuration": {
    "configurationKey": [
       ...
       {
        "key": "StandardKey",
        "readonly": false,
        "value": "StandardValue",
        "visible": true,
        "reboot": false
      },
      ...
      {
        "key": "VendorKey",
        "readonly": false,
        "value": "VendorValue",
        "visible": false,
        "reboot": true
      },
      ...
    ]
  }
```

#### AutomaticTransactionGenerator section syntax example

##### Type definition:

```ts
type AutomaticTransactionGeneratorConfiguration = {
  enable: boolean
  minDuration: number
  maxDuration: number
  minDelayBetweenTwoTransactions: number
  maxDelayBetweenTwoTransactions: number
  probabilityOfStart: number
  stopAfterHours: number
  stopAbsoluteDuration: boolean
  requireAuthorize?: boolean
  idTagDistribution?: 'random' | 'round-robin' | 'connector-affinity'
}
```

##### Example:

```json
  "AutomaticTransactionGenerator": {
    "enable": false,
    "minDuration": 60,
    "maxDuration": 80,
    "minDelayBetweenTwoTransactions": 15,
    "maxDelayBetweenTwoTransactions": 30,
    "probabilityOfStart": 1,
    "stopAfterHours": 0.3,
    "requireAuthorize": true,
    "idTagDistribution": "random"
  }
```

#### Connectors section syntax example

```json
  "Connectors": {
    "0": {},
    "1": {
      "bootStatus": "Available",
      "maximumPower": 50000,
      "MeterValues": [
        ...
        {
          "unit": "W",
          "measurand": "Power.Active.Import",
          "phase": "L1-N",
          "value": "5000",
          "fluctuationPercent": "10"
        },
        ...
        {
          "unit": "A",
          "measurand": "Current.Import",
          "minimum": "0.5"
        },
        ...
        {
          "unit": "Wh"
        },
        ...
      ]
    }
  },
```

#### Evses section syntax example

`MeterValues` can be defined at EVSE-level or at connector-level. EVSE-level definitions apply to all connectors of the EVSE and override connector-level definitions.

##### MeterValues at EVSE-level

```json
  "Evses": {
    "0": {
      "Connectors": {
        "0": {}
      }
    },
    "1": {
      "MeterValues": [
        ...
        {
          "unit": "W",
          "measurand": "Power.Active.Import",
          "phase": "L1-N",
          "value": "5000",
          "fluctuationPercent": "10"
        },
        ...
        {
          "unit": "A",
          "measurand": "Current.Import",
          "minimum": "0.5"
        },
        ...
        {
          "unit": "Wh"
        },
        ...
      ],
      "Connectors": {
        "1": {
          "bootStatus": "Available"
        }
      }
    }
  },
```

##### MeterValues at connector-level

```json
  "Evses": {
    "0": {
      "Connectors": {
        "0": {}
      }
    },
    "1": {
      "Connectors": {
        "1": {
          "bootStatus": "Available",
          "maximumPower": 22080,
          "MeterValues": [
            ...
            {
              "unit": "W",
              "measurand": "Power.Active.Import",
              "phase": "L1-N",
              "value": "5000",
              "fluctuationPercent": "10"
            },
            ...
            {
              "unit": "A",
              "measurand": "Current.Import",
              "minimum": "0.5"
            },
            ...
            {
              "unit": "Wh"
            },
            ...
          ]
        }
      }
    }
  },
```

#### EV profile file format

The EV profile file is a JSON file referenced by the `evProfilesFile` template field. It defines a pool of EV charging profiles from which one is selected per transaction (weighted random, seeded deterministically). Consumed only when `coherentMeterValues` is `true`.

**Schema** (`<assets-dir>/<name>.json`):

```json
{
  "profiles": [
    {
      "id": "city-ev-40kWh",
      "weight": 3,
      "batteryCapacityWh": 40000,
      "maxPowerW": 11000,
      "initialSocPercentMin": 15,
      "initialSocPercentMax": 55,
      "chargingCurve": [
        { "socPercent": 0, "powerFraction": 1.0 },
        { "socPercent": 75, "powerFraction": 1.0 },
        { "socPercent": 90, "powerFraction": 0.4 },
        { "socPercent": 100, "powerFraction": 0.08 }
      ]
    }
  ]
}
```

| Field                  | Type                              | Constraints        | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------- | --------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | string                            | non-empty          | Unique profile identifier (used in logs)                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `batteryCapacityWh`    | number                            | > 0                | Battery capacity in Wh. Bounds ΔSoC per ΔE sample                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `maxPowerW`            | number                            | > 0                | Maximum EV acceptance power in W at SoC = 0                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `weight`               | number                            | ≥ 0                | Relative selection weight. Higher weight increases the probability this profile is chosen for a transaction. A weight of 0 disables the profile                                                                                                                                                                                                                                                                                                                                                     |
| `initialSocPercentMin` | number                            | [0, 100]           | Minimum initial SoC (%) at transaction start. If greater than `initialSocPercentMax`, the two values are swapped and a warning is logged                                                                                                                                                                                                                                                                                                                                                            |
| `initialSocPercentMax` | number                            | [0, 100]           | Maximum initial SoC (%) at transaction start. See `initialSocPercentMin` for swap-and-warn behavior when bounds are inverted                                                                                                                                                                                                                                                                                                                                                                        |
| `powerFactor`          | number                            | [0.5, 1], optional | Optional cos φ between real and apparent power. Absent ⇒ `1` (unity, current behavior preserved). AC only: multiplies the divisor in the per-phase current derivation `I = P / (V · phases · powerFactor)`, so `I` rises inversely proportional to `powerFactor` for a given delivered active power. Ignored on DC profiles (`P = V·I` has no reactive component). Lower bound `0.5` blocks configuration values that would drive the divisor toward zero; real onboard chargers sit at `0.98..1.0` |
| `rampShape`            | `'linear'` \| `'sigmoid'`         | optional           | Optional ramp-up shape between session start and full-power acceptance. Absent ⇒ `'linear'` (current behavior preserved). `'sigmoid'` selects an S-shaped logistic pinned at `f(0) = 0` and `f(rampUpDurationMs) = 1` that models CCS/CHAdeMO handshake and pre-charge behavior more faithfully                                                                                                                                                                                                     |
| `chargingCurve`        | `{ socPercent, powerFraction }[]` | non-empty, sorted  | Piecewise-linear taper of EV acceptance power as a fraction of `maxPowerW`. Must be sorted non-decreasing by `socPercent`. `powerFraction` in [0, 1]                                                                                                                                                                                                                                                                                                                                                |

A template file is available at [src/assets/ev-profiles-template.json](./src/assets/ev-profiles-template.json).

**Template resolution scope.** When `coherentMeterValues` is `true`, EVSE-level `MeterValues` (when defined and non-empty) override connector-level definitions for every connector under that EVSE; connector-level `MeterValues` are used when the connector is not grouped under an EVSE (flat `Connectors` map station layout) or when the EVSE-level array is undefined or empty. Note: each connector draws its `MeterValues` from a single source — the EVSE-level definition when it applies, otherwise the connector's own definition; definitions are never combined across sibling connectors of the same EVSE.

**Phase-qualified measurands.** When a connector template carries a `phase` field, the coherent generator emits one `SampledValue` per matching template with phase-aware values:

- `Voltage`: `L1-N`/`L2-N`/`L3-N` emit the sampled phase voltage; `L1-L2`/`L2-L3`/`L3-L1` emit `sqrt(phases) × sampled phase voltage` (unsupported when `phases < 2`); `N` emits 0.
- `Power.Active.Import`: no phase emits total power; `L1-N`/`L2-N`/`L3-N` emit `P / phases`; line-to-line and `N` phases are unsupported and the template is skipped with a warning.
- `Current.Import`: any line phase (`L1`/`L2`/`L3` or `L1-N`/`L2-N`/`L3-N`) emits `sample.currentA` (balanced 3-phase Y assumption); `N` emits 0; line-to-line phase is unsupported.
- `Energy.Active.Import.Register`: no phase emits the aggregate register; `L1-N`/`L2-N`/`L3-N` emit `register / phases` (balanced 3-phase Y contribution per phase); line-to-line and `N` phases are unsupported. On OCPP 2.0.1 stations, when `SampledDataCtrlr.RegisterValuesWithoutPhases` is `true`, templates are grouped into identity families keyed by `(context, format, location, unit)`; within each family, per-phase L-N register templates are filtered out and, when a family has no aggregate template configured, an aggregate is synthesized from the first suppressed L-N of that family (phase cleared, other identity fields preserved) so the spec requirement "will only report the total energy over all phases" holds per family. On OCPP 1.6 stations this configuration key is absent by default, so per-phase register filtering does not apply and each configured phase register is emitted as-is.
- `SoC`: aggregate scalar; phase-qualified templates are skipped with a warning.

### Charging station configuration

**`<assets-dir>/configurations/[<template-relative-parent>/]<hashId>.json`**:

The charging station configuration file is automatically generated at startup from the charging station configuration template file and is persistent.

The optional `<template-relative-parent>/` segment preserves the template's parent directories under `station-templates`; it is omitted for flat templates. For example, `station-templates/vendor/model.json` persists to `<assets-dir>/configurations/vendor/<hashId>.json`.

The charging station configuration file content can be regenerated partially on matching charging station configuration template file changes. The charging station serial number is kept unchanged.

#### stationInfo section (optional)

The syntax is similar to charging station configuration template with some added fields like the charging station id (name) and the 'Configuration' section removed.

That section is overwritten on matching charging station configuration template file changes.

#### connectorsStatus section

The syntax is similar to charging station configuration template 'Connectors' section with some added fields.

That section is overwritten on matching charging station configuration template file changes.

#### evsesStatus section

The syntax is similar to charging station configuration template 'Evses' section with some added fields.

That section is overwritten on matching charging station configuration template file changes.

#### automaticTransactionGenerator section (optional)

The syntax is similar to the charging station configuration template 'AutomaticTransactionGenerator' section.

That section is overwritten on matching charging station configuration template file changes.

#### automaticTransactionGeneratorStatuses section

That section is not overwritten on matching charging station configuration template file changes.

#### configurationKey section (optional)

The syntax is similar to the charging station configuration template 'Configuration' section.

That section is not overwritten on matching charging station configuration template file changes.

## Docker

In the [docker](./docker) folder:

```shell
make
```

The bundled Docker Compose configuration publishes the UI server on host loopback only (`127.0.0.1:8080:8080`) and disables `requireTlsForNonLoopback` for this local-only plaintext path. To expose the UI through a public host or reverse proxy, keep `requireTlsForNonLoopback` enabled and set `uiServer.accessPolicy.allowedHosts`, `allowedOrigins`, and `trustedProxies` in `docker/config.json` accordingly.

<!-- Or with the optional git submodules:

```shell
make SUBMODULES_INIT=true
``` -->

## OCPP-J commands supported

### Version 1.6

#### Core Profile

- :white_check_mark: Authorize
- :white_check_mark: BootNotification
- :white_check_mark: ChangeAvailability
- :white_check_mark: ChangeConfiguration
- :white_check_mark: ClearCache
- :white_check_mark: DataTransfer
- :white_check_mark: GetConfiguration
- :white_check_mark: Heartbeat
- :white_check_mark: MeterValues
- :white_check_mark: RemoteStartTransaction
- :white_check_mark: RemoteStopTransaction
- :white_check_mark: Reset
- :white_check_mark: StartTransaction
- :white_check_mark: StatusNotification
- :white_check_mark: StopTransaction
- :white_check_mark: UnlockConnector

#### Firmware Management Profile

- :white_check_mark: GetDiagnostics
- :white_check_mark: DiagnosticsStatusNotification
- :white_check_mark: FirmwareStatusNotification
- :white_check_mark: UpdateFirmware

#### Local Auth List Management Profile

- :white_check_mark: GetLocalListVersion
- :white_check_mark: SendLocalList

#### Reservation Profile

- :white_check_mark: CancelReservation
- :white_check_mark: ReserveNow

#### Smart Charging Profile

- :white_check_mark: ClearChargingProfile
- :white_check_mark: GetCompositeSchedule
- :white_check_mark: SetChargingProfile

#### Remote Trigger Profile

- :white_check_mark: TriggerMessage

### Version 2.0.x

#### A. Security

- :white_check_mark: SecurityEventNotification

#### B. Provisioning

- :white_check_mark: BootNotification
- :white_check_mark: GetBaseReport
- :white_check_mark: GetVariables
- :white_check_mark: NotifyReport
- :white_check_mark: SetNetworkProfile
- :white_check_mark: SetVariables

> **Note**: `SetNetworkProfile` validates and accepts valid requests but does not persist the connection profile data (B09.FR.01).

#### C. Authorization

- :white_check_mark: Authorize
- :white_check_mark: ClearCache

#### D. LocalAuthorizationListManagement

- :white_check_mark: GetLocalListVersion
- :white_check_mark: SendLocalList

#### E. Transactions

- :white_check_mark: GetTransactionStatus
- :white_check_mark: RequestStartTransaction
- :white_check_mark: RequestStopTransaction
- :white_check_mark: TransactionEvent

#### F. RemoteControl

- :white_check_mark: Reset
- :white_check_mark: TriggerMessage
- :white_check_mark: UnlockConnector

#### G. Availability

- :white_check_mark: ChangeAvailability
- :white_check_mark: Heartbeat
- :white_check_mark: MeterValues
- :white_check_mark: StatusNotification

#### J. Diagnostics

- :white_check_mark: GetLog
- :white_check_mark: LogStatusNotification

#### L. FirmwareManagement

- :white_check_mark: FirmwareStatusNotification
- :white_check_mark: UpdateFirmware

#### M. ISO 15118 CertificateManagement

- :white_check_mark: CertificateSigned
- :white_check_mark: DeleteCertificate
- :white_check_mark: Get15118EVCertificate
- :white_check_mark: GetCertificateStatus
- :white_check_mark: GetInstalledCertificateIds
- :white_check_mark: InstallCertificate
- :white_check_mark: SignCertificate

> **Note**: Certificate hierarchy verification required by A02.FR.06 is not implemented; only validity period is checked.

#### N. CustomerInformation

- :white_check_mark: CustomerInformation
- :white_check_mark: NotifyCustomerInformation

#### P. DataTransfer

- :white_check_mark: DataTransfer

## OCPP-J standard parameters supported

All kind of OCPP parameters are supported in charging station configuration or charging station configuration template file. The list here mention the standard ones also handled automatically in the simulator.

### Version 1.6

#### Core Profile

- :white_check_mark: AuthorizeRemoteTxRequests (type: boolean) (units: -)
- :x: ClockAlignedDataInterval (type: integer) (units: seconds)
- :white_check_mark: ConnectionTimeOut (type: integer) (units: seconds)
- :x: GetConfigurationMaxKeys (type: integer) (units: -)
- :white_check_mark: HeartbeatInterval (type: integer) (units: seconds)
- :x: LocalAuthorizeOffline (type: boolean) (units: -)
- :x: LocalPreAuthorize (type: boolean) (units: -)
- :x: MeterValuesAlignedData (type: CSL) (units: -)
- :white_check_mark: MeterValuesSampledData (type: CSL) (units: -)
- :white_check_mark: MeterValueSampleInterval (type: integer) (units: seconds)
- :white_check_mark: NumberOfConnectors (type: integer) (units: -)
- :x: ResetRetries (type: integer) (units: times)
- :white_check_mark: ConnectorPhaseRotation (type: CSL) (units: -)
- :x: StopTransactionOnEVSideDisconnect (type: boolean) (units: -)
- :x: StopTransactionOnInvalidId (type: boolean) (units: -)
- :x: StopTxnAlignedData (type: CSL) (units: -)
- :x: StopTxnSampledData (type: CSL) (units: -)
- :white_check_mark: SupportedFeatureProfiles (type: CSL) (units: -)
- :x: TransactionMessageAttempts (type: integer) (units: times)
- :x: TransactionMessageRetryInterval (type: integer) (units: seconds)
- :x: UnlockConnectorOnEVSideDisconnect (type: boolean) (units: -)
- :white_check_mark: WebSocketPingInterval (type: integer) (units: seconds)

#### Firmware Management Profile

- _none_

#### Local Auth List Management Profile

- :white_check_mark: LocalAuthListEnabled (type: boolean) (units: -)
- :white_check_mark: LocalAuthListMaxLength (type: integer) (units: -)
- :white_check_mark: SendLocalListMaxLength (type: integer) (units: -)

#### Reservation Profile

- :white_check_mark: ReserveConnectorZeroSupported (type: boolean) (units: -)

#### Smart Charging Profile

- :x: ChargeProfileMaxStackLevel (type: integer) (units: -)
- :x: ChargingScheduleAllowedChargingRateUnit (type: CSL) (units: -)
- :x: ChargingScheduleMaxPeriods (type: integer) (units: -)
- :x: MaxChargingProfilesInstalled (type: integer) (units: -)

#### Remote Trigger Profile

- _none_

#### Vendor-specific Configuration Keys

- :white_check_mark: AlignedDataSignReadings (type: boolean) (units: -) **(vendor-specific)**
- :white_check_mark: AlignedDataSignUpdatedReadings (type: boolean) (units: -) **(vendor-specific)**
- :white_check_mark: MeterPublicKey[ConnectorID] (type: string) (units: -) **(vendor-specific)**
- :white_check_mark: PublicKeyWithSignedMeterValue (type: optionlist) (units: -) **(vendor-specific)**
- :white_check_mark: SampledDataSignReadings (type: boolean) (units: -) **(vendor-specific)**
- :white_check_mark: SampledDataSignStartedReadings (type: boolean) (units: -) **(vendor-specific)**
- :white_check_mark: SampledDataSignUpdatedReadings (type: boolean) (units: -) **(vendor-specific)**
- :white_check_mark: SigningMethod (type: string) (units: -) **(vendor-specific)**
- :white_check_mark: StartTxnSampledData (type: memberlist) (units: -) **(vendor-specific)**

### Version 2.0.x

#### AlignedDataCtrlr

- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: Interval (type: integer) (units: seconds)
- :white_check_mark: Measurands (type: memberlist) (units: -)
- :white_check_mark: SendDuringIdle (type: boolean) (units: -)
- :white_check_mark: SignReadings (type: boolean) (units: -)
- :white_check_mark: SignUpdatedReadings (type: boolean) (units: -) **(vendor-specific)**
- :white_check_mark: TxEndedInterval (type: integer) (units: seconds)
- :white_check_mark: TxEndedMeasurands (type: memberlist) (units: -)

#### AuthCacheCtrlr

- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: DisablePostAuthorize (type: boolean) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: LifeTime (type: integer) (units: -)
- :white_check_mark: Policy (type: optionlist) (units: -)
- :white_check_mark: Storage (type: integer) (units: -)

#### AuthCtrlr

- :white_check_mark: AdditionalInfoItemsPerMessage (type: integer) (units: -)
- :white_check_mark: AuthorizeRemoteStart (type: boolean) (units: -)
- :white_check_mark: DisableRemoteAuthorization (type: boolean) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: LocalAuthorizationOffline (type: boolean) (units: -)
- :white_check_mark: LocalPreAuthorization (type: boolean) (units: -)
- :white_check_mark: MasterPassGroupId (type: string) (units: -)
- :white_check_mark: OfflineTxForUnknownIdEnabled (type: boolean) (units: -)

#### CHAdeMOCtrlr

- :white_check_mark: AutoManufacturerCode (type: integer) (units: -)
- :white_check_mark: CHAdeMOProtocolNumber (type: integer) (units: -)
- :white_check_mark: DynamicControl (type: boolean) (units: -)
- :white_check_mark: HighCurrentControl (type: boolean) (units: -)
- :white_check_mark: HighVoltageControl (type: boolean) (units: -)
- :white_check_mark: SelftestActive (type: boolean) (units: -)
- :white_check_mark: VehicleStatus (type: boolean) (units: -)

#### ChargingStation

- :white_check_mark: AllowNewSessionsPendingFirmwareUpdate (type: boolean) (units: -)
- :white_check_mark: AvailabilityState (type: optionlist) (units: -)
- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: ConnectionUrl (type: string) (units: -) **(vendor-specific)**
- :white_check_mark: Model (type: string) (units: -)
- :white_check_mark: SupplyPhases (type: integer) (units: -)
- :white_check_mark: VendorName (type: string) (units: -)
- :white_check_mark: WebSocketPingInterval (type: integer) (units: seconds)

#### ClockCtrlr

- :white_check_mark: DateTime (type: datetime) (units: -)
- :white_check_mark: NextTimeOffsetTransitionDateTime (type: datetime) (units: -)
- :white_check_mark: NtpServerUri (type: string) (units: -)
- :white_check_mark: NtpSource (type: optionlist) (units: -)
- :white_check_mark: TimeAdjustmentReportingThreshold (type: integer) (units: -)
- :white_check_mark: TimeOffset (type: string) (units: -)
- :white_check_mark: TimeSource (type: sequencelist) (units: -)
- :white_check_mark: TimeZone (type: string) (units: -)

#### DeviceDataCtrlr

- :white_check_mark: BytesPerMessage (type: integer) (units: -)
- :white_check_mark: ConfigurationValueSize (type: integer) (units: characters)
- :white_check_mark: ItemsPerMessage (type: integer) (units: -)
- :white_check_mark: ReportingValueSize (type: integer) (units: characters)
- :white_check_mark: ValueSize (type: integer) (units: characters)

#### DisplayMessageCtrlr

- :white_check_mark: DisplayMessages (type: integer) (units: -)
- :white_check_mark: SupportedFormats (type: memberlist) (units: -)
- :white_check_mark: SupportedPriorities (type: memberlist) (units: -)

#### EVSE

- :white_check_mark: AllowReset (type: boolean) (units: -)
- :white_check_mark: AvailabilityState (type: optionlist) (units: -)
- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: EvseId (type: string) (units: -)
- :white_check_mark: ISO15118EvseId (type: string) (units: -)
- :white_check_mark: Power (type: decimal) (units: W)
- :white_check_mark: SupplyPhases (type: integer) (units: -)

#### FirmwareCtrlr

- :white_check_mark: SimulateSignatureVerificationFailure (type: boolean) (units: -) **(vendor-specific)**

#### FiscalMetering

- :white_check_mark: PublicKey (type: string) (units: -) **(vendor-specific)**
- :white_check_mark: SigningMethod (type: string) (units: -) **(vendor-specific)**

#### ISO15118Ctrlr

- :white_check_mark: CentralContractValidationAllowed (type: boolean) (units: -)
- :white_check_mark: ContractCertificateInstallationEnabled (type: boolean) (units: -)
- :white_check_mark: ContractValidationOffline (type: boolean) (units: -)
- :white_check_mark: CountryName (type: string) (units: -)
- :white_check_mark: MaxScheduleEntries (type: integer) (units: -)
- :white_check_mark: PnCEnabled (type: boolean) (units: -)
- :white_check_mark: RequestMeteringReceipt (type: boolean) (units: -)
- :white_check_mark: RequestedEnergyTransferMode (type: optionlist) (units: -)
- :white_check_mark: SeccId (type: string) (units: -)
- :white_check_mark: V2GCertificateInstallationEnabled (type: boolean) (units: -)

#### LocalAuthListCtrlr

- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: BytesPerMessage (type: integer) (units: -)
- :white_check_mark: DisablePostAuthorize (type: boolean) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: Entries (type: integer) (units: -)
- :white_check_mark: ItemsPerMessage (type: integer) (units: -)
- :white_check_mark: Storage (type: integer) (units: -)

#### MonitoringCtrlr

- :white_check_mark: ActiveMonitoringBase (type: optionlist) (units: -)
- :white_check_mark: ActiveMonitoringLevel (type: integer) (units: -)
- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: BytesPerMessage (type: integer) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: ItemsPerMessage (type: integer) (units: -)
- :white_check_mark: MonitoringBase (type: optionlist) (units: -)
- :white_check_mark: MonitoringLevel (type: integer) (units: -)
- :white_check_mark: OfflineQueuingSeverity (type: integer) (units: -)

#### OCPPCommCtrlr

- :white_check_mark: ActiveNetworkProfile (type: string) (units: -)
- :white_check_mark: FieldLength (type: integer) (units: -)
- :white_check_mark: FileTransferProtocols (type: memberlist) (units: -)
- :white_check_mark: HeartbeatInterval (type: integer) (units: seconds)
- :white_check_mark: MessageAttemptInterval (type: integer) (units: seconds)
- :white_check_mark: MessageAttempts (type: integer) (units: -)
- :white_check_mark: MessageTimeout (type: integer) (units: seconds)
- :white_check_mark: NetworkConfigurationPriority (type: string) (units: -)
- :white_check_mark: NetworkProfileConnectionAttempts (type: integer) (units: -)
- :white_check_mark: OfflineThreshold (type: integer) (units: seconds)
- :white_check_mark: PublicKeyWithSignedMeterValue (type: optionlist) (units: -)
- :white_check_mark: QueueAllMessages (type: boolean) (units: -)
- :white_check_mark: ResetRetries (type: integer) (units: -)
- :white_check_mark: RetryBackOffRandomRange (type: integer) (units: -)
- :white_check_mark: RetryBackOffRepeatTimes (type: integer) (units: -)
- :white_check_mark: RetryBackOffWaitMinimum (type: integer) (units: -)
- :white_check_mark: UnlockOnEVSideDisconnect (type: boolean) (units: -)
- :white_check_mark: WebSocketPingInterval (type: integer) (units: seconds)

#### ReservationCtrlr

- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: NonEvseSpecific (type: boolean) (units: -)

#### SampledDataCtrlr

- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: RegisterValuesWithoutPhases (type: boolean) (units: -)
- :white_check_mark: SignReadings (type: boolean) (units: -)
- :white_check_mark: SignStartedReadings (type: boolean) (units: -) **(vendor-specific)**
- :white_check_mark: SignUpdatedReadings (type: boolean) (units: -) **(vendor-specific)**
- :white_check_mark: TxEndedInterval (type: integer) (units: seconds)
- :white_check_mark: TxEndedMeasurands (type: memberlist) (units: -)
- :white_check_mark: TxStartedMeasurands (type: memberlist) (units: -)
- :white_check_mark: TxUpdatedInterval (type: integer) (units: seconds)
- :white_check_mark: TxUpdatedMeasurands (type: memberlist) (units: -)

#### SecurityCtrlr

- :white_check_mark: AdditionalRootCertificateCheck (type: boolean) (units: -)
- :white_check_mark: BasicAuthPassword (type: string) (units: -)
- :white_check_mark: CertSigningRepeatTimes (type: integer) (units: -)
- :white_check_mark: CertSigningWaitMinimum (type: integer) (units: seconds)
- :white_check_mark: CertificateEntries (type: integer) (units: -)
- :white_check_mark: CertificatePrivateKey (type: string) (units: -) **(vendor-specific)**
- :white_check_mark: Identity (type: string) (units: -)
- :white_check_mark: MaxCertificateChainSize (type: integer) (units: -)
- :white_check_mark: OrganizationName (type: string) (units: -)
- :white_check_mark: SecurityProfile (type: integer) (units: -)

#### SmartChargingCtrlr

- :white_check_mark: ACPhaseSwitchingSupported (type: boolean) (units: -)
- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: Entries (type: integer) (units: -)
- :white_check_mark: ExternalControlSignalsEnabled (type: boolean) (units: -)
- :white_check_mark: LimitChangeSignificance (type: decimal) (units: percent)
- :white_check_mark: NotifyChargingLimitWithSchedules (type: boolean) (units: -)
- :white_check_mark: PeriodsPerSchedule (type: integer) (units: -)
- :white_check_mark: Phases3to1 (type: boolean) (units: -)
- :white_check_mark: ProfileStackLevel (type: integer) (units: -)
- :white_check_mark: RateUnit (type: memberlist) (units: -)

#### TariffCostCtrlr

- :white_check_mark: Available (type: boolean) (units: -)
- :white_check_mark: Currency (type: string) (units: -)
- :white_check_mark: Enabled (type: boolean) (units: -)
- :white_check_mark: TariffFallbackMessage (type: string) (units: -)
- :white_check_mark: TotalCostFallbackMessage (type: string) (units: -)

#### TxCtrlr

- :white_check_mark: ChargingTime (type: decimal) (units: seconds)
- :white_check_mark: EVConnectionTimeOut (type: integer) (units: seconds)
- :white_check_mark: MaxEnergyOnInvalidId (type: integer) (units: Wh)
- :white_check_mark: StopTxOnEVSideDisconnect (type: boolean) (units: -)
- :white_check_mark: StopTxOnInvalidId (type: boolean) (units: -)
- :white_check_mark: TxBeforeAcceptedEnabled (type: boolean) (units: -)
- :white_check_mark: TxStartPoint (type: memberlist) (units: -)
- :white_check_mark: TxStopPoint (type: memberlist) (units: -)

## UI Protocol

Protocol to control the simulator via the UI server. Three transport types are available:

### MCP Protocol (Model Context Protocol)

The recommended transport for programmatic access. [MCP](https://modelcontextprotocol.io/specification) enables LLM agents and AI tools to discover and use the simulator's capabilities automatically.

#### Agent configuration

| Parameter        | Value                      | Description                                                                           |
| ---------------- | -------------------------- | ------------------------------------------------------------------------------------- |
| URL              | `http://<host>:<port>/mcp` | Streamable HTTP endpoint (stateless)                                                  |
| Transport        | Streamable HTTP            | `POST /mcp` for requests, `GET /mcp` for SSE stream, `DELETE /mcp` for session close  |
| Authentication   | Basic Auth (optional)      | If enabled in simulator config, use `Authorization: Basic <base64(user:pass)>` header |
| Protocol version | `2025-03-26`               | MCP specification version                                                             |

### WebSocket Protocol

SRPC protocol over WebSocket for real-time dashboard communication. PDU stands for 'Protocol Data Unit'.

```mermaid
sequenceDiagram
Client->>UI Server: request
UI Server->>Client: response
Note over UI Server,Client: WebSocket
```

- Request:  
  [`uuid`, `ProcedureName`, `PDU`]  
  `uuid`: String uniquely representing this request  
  `ProcedureName`: The procedure to run on the simulator  
  `PDU`: The parameters for said procedure

- Response:  
  [`uuid`, `PDU`]  
  `uuid`: String uniquely linking the response to the request  
  `PDU`: Response parameters to requested procedure

To learn how to use the WebSocket protocol to pilot the simulator, an [Insomnia](https://insomnia.rest/) WebSocket requests collection is available in [src/assets/ui-protocol](./src/assets/ui-protocol) directory.

#### Version 0.0.1

Set the WebSocket header _Sec-WebSocket-Protocol_ to `ui0.0.1`.

##### Procedures

###### Simulator State

- Request:  
  `ProcedureName`: 'simulatorState'  
  `PDU`: {}

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `state`: {  
  `version`: string,  
  `configuration`: ConfigurationData,  
  `started`: boolean,  
  `templateStatistics`: Record<string, TemplateStatistics>  
  }  
  }

###### Start Simulator

- Request:  
  `ProcedureName`: 'startSimulator'  
  `PDU`: {}

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure'  
  }

###### Stop Simulator

- Request:  
  `ProcedureName`: 'stopSimulator'  
  `PDU`: {}

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure'  
  }

###### List Charging Station Templates

- Request:  
  `ProcedureName`: 'listTemplates'  
  `PDU`: {}

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `templates`: string[]  
  }

###### Add Charging Stations

- Request:  
  `ProcedureName`: 'addChargingStations'  
  `PDU`: {  
  `template`: string,  
  `numberOfStations`: number,  
  `options?`: {  
  `autoRegister?`: boolean,  
  `autoStart?`: boolean,  
  `baseName?`: string,  
  `enableStatistics?`: boolean,  
  `fixedName?`: boolean,  
  `nameSuffix?`: string,  
  `ocppStrictCompliance?`: boolean,  
  `persistentConfiguration?`: boolean,  
  `stopTransactionsOnStopped?`: boolean,  
  `supervisionPassword?`: string,  
  `supervisionUrls?`: string | string[],  
  `supervisionUser?`: string  
  }  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array (optional),  
  `hashIdsFailed`: charging station unique identifier strings array (optional)  
  }

###### Delete Charging Stations

- Request:  
  `ProcedureName`: 'deleteChargingStations'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  `deleteConfiguration?`: boolean  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Set Charging Station Supervision URL

- Request:  
  `ProcedureName`: 'setSupervisionUrl'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  `url`: absolute URL string,  
  `supervisionUser?`: string,  
  `supervisionPassword?`: string  
  }  
  `url` is required and must be an absolute URL. `supervisionUser` must not contain `:` (RFC 7617). `supervisionUser` and `supervisionPassword` are each optional and independent: a string (including `""`, which clears the field) updates the value; omitting the field preserves the existing value. Changes take effect on the next WebSocket (re)connect.

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Change Configuration

- Request:  
  `ProcedureName`: 'changeConfiguration'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  `key`: string,  
  `value`: string  
  }  
  `key` and `value` are both required: `key` is a non-empty OCPP configuration key name and `value` is the new value as a string. Read-only keys are rejected, as are values invalid for the target key (e.g. a non-integer or empty value for a numeric key). Accepted changes apply the OCPP specification side effects (e.g. a `reboot` key returns a reboot-required status).

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Performance Statistics

- Request:  
  `ProcedureName`: 'performanceStatistics'  
  `PDU`: {}

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `performanceStatistics`: Statistics[]  
  }

###### List Charging Stations

- Request:  
  `ProcedureName`: 'listChargingStations'  
  `PDU`: {}

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `chargingStations`: ChargingStationData[]  
  }

###### Start Charging Station

- Request:  
  `ProcedureName`: 'startChargingStation'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations)  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Stop Charging Station

- Request:  
  `ProcedureName`: 'stopChargingStation'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations)  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Open Connection

- Request:  
  `ProcedureName`: 'openConnection'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations)  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Close Connection

- Request:  
  `ProcedureName`: 'closeConnection'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations)  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Start Automatic Transaction Generator

- Request:  
  `ProcedureName`: 'startAutomaticTransactionGenerator'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  `connectorIds`: physical connector id integer array (>= 1, optional, default: all connectors)  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Stop Automatic Transaction Generator

- Request:  
  `ProcedureName`: 'stopAutomaticTransactionGenerator'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  `connectorIds`: physical connector id integer array (>= 1, optional, default: all connectors)  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Lock Connector

- Request:  
  `ProcedureName`: 'lockConnector'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  `connectorId`: connector id integer (>= 0; 0 is the main controller, which holds no cable lock)  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### Unlock Connector

- Request:  
  `ProcedureName`: 'unlockConnector'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  `connectorId`: physical connector id integer (>= 1)  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

###### OCPP commands trigger

- Request:  
  `ProcedureName`: 'commandName' (the OCPP command name in camel case)  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  ...`commandPayload`  
  } (the OCPP command payload with some optional fields added to target the simulated charging stations)

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

Available OCPP command procedure names:

OCPP 1.6: `authorize`, `bootNotification`, `dataTransfer`, `diagnosticsStatusNotification`, `firmwareStatusNotification`, `heartbeat`, `meterValues`, `startTransaction`, `statusNotification`, `stopTransaction`

OCPP 2.0.x: `bootNotification`, `firmwareStatusNotification`, `get15118EVCertificate`, `getCertificateStatus`, `heartbeat`, `logStatusNotification`, `meterValues`, `notifyCustomerInformation`, `notifyReport`, `securityEventNotification`, `signCertificate`, `statusNotification`, `transactionEvent`

Examples:

- **Authorize**
- Request:  
  `ProcedureName`: 'authorize'  
  `PDU`: {  
  `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
  `idTag`: RFID tag string  
  }

- Response:  
  `PDU`: {  
  `status`: 'success' | 'failure',  
  `hashIdsSucceeded`: charging station unique identifier strings array,  
  `hashIdsFailed`: charging station unique identifier strings array (optional),  
  `responsesFailed`: failed responses payload array (optional)  
  }

- **Meter Values**
  - Request:  
    `ProcedureName`: 'meterValues'  
    `PDU`: {  
    `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
    `connectorId?` or `evseId?`: connector or EVSE identifier integer (>= 0; 0 designates the main power meter); at least one is required,  
    `meterValue?`: array of meter value objects, each with a required `sampledValue` array; omit to use the station's current values  
    }

  - Response:  
    `PDU`: {  
    `status`: 'success' | 'failure',  
    `hashIdsSucceeded`: charging station unique identifier strings array,  
    `hashIdsFailed`: charging station unique identifier strings array (optional),  
    `responsesFailed`: failed responses payload array (optional)  
    }

- **Start Transaction**
  - Request:  
    `ProcedureName`: 'startTransaction'  
    `PDU`: {  
    `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
    `connectorId`: physical connector id integer (>= 1),  
    `idTag?`: RFID tag string (optional, defaults to `'00000000'`)  
    }

  - Response:  
    `PDU`: {  
    `status`: 'success' | 'failure',  
    `hashIdsSucceeded`: charging station unique identifier strings array,  
    `hashIdsFailed`: charging station unique identifier strings array (optional),  
    `responsesFailed`: failed responses payload array (optional)  
    }

- **Stop Transaction**
  - Request:  
    `ProcedureName`: 'stopTransaction'  
    `PDU`: {  
    `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
    `transactionId`: transaction id integer  
    }

  The connector is resolved from the transaction, hence no connector identifier is sent.

  - Response:  
    `PDU`: {  
    `status`: 'success' | 'failure',  
    `hashIdsSucceeded`: charging station unique identifier strings array,  
    `hashIdsFailed`: charging station unique identifier strings array (optional),  
    `responsesFailed`: failed responses payload array (optional)  
    }

- **Status Notification**
  - Request:  
    `ProcedureName`: 'statusNotification'  
    `PDU`: {  
    `hashIds`: charging station unique identifier strings array (optional, default: all charging stations),  
    `connectorId`: connector id integer (>= 0, 0 designates the charging station main controller),  
    `evseId?`: EVSE id integer (>= 0),  
    `errorCode?`: connector error code (optional, absent from the OCPP 2.0.1 request),  
    `status` or `connectorStatus`: connector status  
    }

  - Response:  
    `PDU`: {  
    `status`: 'success' | 'failure',  
    `hashIdsSucceeded`: charging station unique identifier strings array,  
    `hashIdsFailed`: charging station unique identifier strings array (optional),  
    `responsesFailed`: failed responses payload array (optional)  
    }

- **Heartbeat**
  - Request:  
    `ProcedureName`: 'heartbeat'  
    `PDU`: {  
    `hashIds`: charging station unique identifier strings array (optional, default: all charging stations)  
    }

  - Response:  
    `PDU`: {  
    `status`: 'success' | 'failure',  
    `hashIdsSucceeded`: charging station unique identifier strings array,  
    `hashIdsFailed`: charging station unique identifier strings array (optional),  
    `responsesFailed`: failed responses payload array (optional)  
    }

### HTTP Protocol (deprecated)

> **Deprecated**: Use `"type": "mcp"` for HTTP-based access to the simulator.

## Support, Feedback, Contributing

This project is open to feature requests/suggestions, bug reports etc. via [GitHub issues](https://github.com/SAP/e-mobility-charging-stations-simulator/issues). Contribution and feedback are encouraged and always welcome. For more information about how to contribute, the project structure, as well as additional contribution information, see our [Contribution Guidelines](./CONTRIBUTING.md).

## Code of Conduct

We as members, contributors, and leaders pledge to make participation in our community a harassment-free experience for everyone. By participating in this project, you agree to abide by its [Code of Conduct](./CODE_OF_CONDUCT.md) at all times.

## Licensing

Copyright 2020-2026 SAP SE or an SAP affiliate company and e-mobility-charging-stations-simulator contributors. Please see our [LICENSE](./LICENSE) for copyright and license information. Detailed information including third-party components and their licensing/copyright information is available [via the REUSE tool](https://api.reuse.software/info/github.com/SAP/e-mobility-charging-stations-simulator).
