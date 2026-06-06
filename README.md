# safe-run

Run untrusted or AI-generated code in a locked-down subprocess and get a structured result back.

`safe-run` is an npm library for Node.js apps that need to execute small snippets without giving them direct access to the host machine. JavaScript and TypeScript run through Deno's permission system. Other languages run through Docker containers with network access disabled, no host mounts, memory/time limits, and a read-only root filesystem.

## Supported Languages

Built-in language targets:

| Language | Backend | Result contract |
| --- | --- | --- |
| `javascript` | Deno | Code is an async function body. Use `return`. |
| `typescript` | Deno | Code is an async function body. Use `return`. |
| `python` | Docker | Script gets `input`; assign `result`. |
| `ruby` | Docker | Script gets `input`; assign `result`. |
| `php` | Docker | Script gets `$input`; assign `$result`. |
| `bash` | Docker | Full program. Use stdout and exit code. |
| `go` | Docker | Full `main.go` program. Use stdout and exit code. |
| `rust` | Docker | Full `main.rs` program. Use stdout and exit code. |
| `java` | Docker | Full `Main.java` program. Use stdout and exit code. |

You can run other languages by passing `dockerImage` and `dockerCommand`.

Aliases are accepted for common names: `js`, `node`, `ts`, `py`, `python3`, `sh`, and `shell`.

## What is it for?

Use `safe-run` when your app needs to evaluate code that did not come from your own trusted codebase.

Good fits:

- Running AI-generated snippets before showing or using their output.
- Evaluating user-provided formulas, transforms, or small scripts.
- Letting users customize simple data-processing logic.
- Testing generated code without giving it direct host access.

Not a good fit:

- Long-running jobs.
- Code that needs real host filesystem, network, or OS access.
- Hostile multi-tenant workloads where VM or microVM isolation is required.
- Perfect "all languages" execution. Each language still needs an installed runtime image.

## Installation

```sh
npm install safe-run
```

`safe-run` has no runtime npm dependencies.

## Runtime Requirements

For JavaScript and TypeScript:

- Node.js 20 or newer.
- Deno available on `PATH`, or passed with `denoPath`.

Install Deno from [deno.com](https://deno.com/) or with:

```sh
curl -fsSL https://deno.land/install.sh | sh
```

For Python, Ruby, PHP, Bash, Go, Rust, Java, or custom languages:

- Docker available on `PATH`, or passed with `dockerPath`.
- The language image already pulled locally.

`safe-run` uses `docker run --pull=never`, so it will not auto-pull images during code execution.

Example image setup:

```sh
docker pull python:3.12-alpine
docker pull ruby:3.3-alpine
docker pull php:8.3-cli-alpine
docker pull bash:5.2-alpine
docker pull golang:1.23-alpine
docker pull rust:1.82-slim
docker pull eclipse-temurin:21-jdk-alpine
```

## Quick Examples

### JavaScript

```ts
import { runSandboxed } from "safe-run";

const result = await runSandboxed("return input.a + input.b", {
  input: { a: 20, b: 22 },
});

console.log(result.ok);     // true
console.log(result.result); // 42
```

### TypeScript

```ts
const result = await runSandboxed(`
const values = input as { a: number; b: number };
const sum: number = values.a + values.b;
return sum;
`, {
  language: "typescript",
  input: { a: 20, b: 22 },
});

console.log(result.result); // 42
```

### Python

```ts
const result = await runSandboxed(`
result = input["a"] + input["b"]
`, {
  language: "python",
  input: { a: 20, b: 22 },
});

console.log(result.result); // 42
```

### Bash

```ts
const result = await runSandboxed(`
echo "hello from bash"
`, {
  language: "bash",
});

console.log(result.ok);     // true
console.log(result.stdout); // "hello from bash\n"
```

## API

```ts
export type SandboxLanguage =
  | "javascript"
  | "typescript"
  | "python"
  | "ruby"
  | "php"
  | "bash"
  | "go"
  | "rust"
  | "java"
  | string;

export type SandboxBackend = "auto" | "deno" | "docker";

export interface SandboxOptions {
  language?: SandboxLanguage;
  backend?: SandboxBackend;
  input?: unknown;
  timeoutMs?: number;
  memoryMb?: number;
  denoPath?: string;
  dockerPath?: string;
  dockerImage?: string;
  dockerCommand?: string[];
  dockerCpus?: number;
  dockerPidsLimit?: number;
  dockerTmpfsMb?: number;
}

export interface SandboxResult {
  ok: boolean;
  result?: unknown;
  stdout: string;
  stderr: string;
  error?: { name: string; message: string };
  timedOut: boolean;
  memoryExceeded: boolean;
  durationMs: number;
}

export function runSandboxed(
  code: string,
  options?: SandboxOptions,
): Promise<SandboxResult>;
```

## Options

| Option | Default | Description |
| --- | --- | --- |
| `language` | `"javascript"` | Language preset to run. |
| `backend` | `"auto"` | Use `"deno"` for JS/TS or `"docker"` for container execution. |
| `input` | `null` | JSON-serializable value passed to supported language wrappers. |
| `timeoutMs` | `5000` | Maximum runtime before the child process is killed. |
| `memoryMb` | `128` | Memory limit. Deno uses V8 old-space; Docker uses `--memory`. |
| `denoPath` | `"deno"` | Deno executable for JS/TS. |
| `dockerPath` | `"docker"` | Docker executable for Docker-backed languages. |
| `dockerImage` | language preset | Override or provide the Docker image. |
| `dockerCommand` | language preset | Override or provide the command inside the container. |
| `dockerCpus` | `1` | Docker CPU limit. |
| `dockerPidsLimit` | `64` | Docker process count limit. |
| `dockerTmpfsMb` | `64` | Size of the writable `/tmp` tmpfs in Docker. |

## Result Shape

Successful code returns `ok: true`:

```json
{
  "ok": true,
  "result": 42,
  "stdout": "",
  "stderr": "",
  "timedOut": false,
  "memoryExceeded": false,
  "durationMs": 120
}
```

Thrown errors or non-zero program exits return `ok: false`:

```ts
const result = await runSandboxed('throw new TypeError("bad input")');

console.log(result.ok);    // false
console.log(result.error); // { name: "TypeError", message: "bad input" }
```

For program-style languages such as Bash, Go, Rust, and Java, `result` is usually undefined. Use `stdout`, `stderr`, and `ok`.

## Custom Docker Languages

For a language without a built-in preset, provide a Docker image and command. The code is sent to the container over stdin. `SAFE_RUN_INPUT` contains the JSON input string.

```ts
const result = await runSandboxed("print('hello')", {
  language: "lua",
  dockerImage: "lua:5.4",
  dockerCommand: ["lua", "-"],
});
```

Pull the image first:

```sh
docker pull lua:5.4
```

## Security Model

### Deno backend

JavaScript and TypeScript run in a Deno subprocess with:

- No `--allow-*` permission flags.
- `--no-prompt`, so permission requests fail instead of hanging.
- No host environment variables passed to the child.
- User code sent over stdin instead of written to a file.
- Timeout, memory, and output capture limits.

This blocks Deno-controlled access to files, network, environment variables, subprocess spawning, FFI, and OS APIs unless Deno itself has a vulnerability.

### Docker backend

Non-JS languages run with Docker using:

- `--network none`
- `--read-only`
- no host volume mounts
- `--memory`
- `--pids-limit`
- `--cpus`
- `--cap-drop ALL`
- `--security-opt no-new-privileges`
- writable `/tmp` only via tmpfs
- `--pull=never`

The container can still read files that exist inside its own image. It should not be able to read your host files because no host directory is mounted.

### Honest limits

`safe-run` is useful for self-hosted, single-tenant execution of untrusted snippets. It is not a guarantee against runtime, kernel, Docker, Deno, or V8 vulnerabilities. For hostile multi-tenant workloads, use stronger isolation such as virtual machines, microVMs, gVisor, Firecracker, or a managed sandbox provider.

## Testing

```sh
npm ci
npm run build
npm test
```

Tests that require Deno are skipped when Deno is absent. Tests that require Docker are skipped when Docker is absent. CI should install Deno and Docker, and pre-pull the language images that you want to verify.

## Publishing

Before publishing:

```sh
npm run build
npm test
npm pack --dry-run
```

The package is configured to publish only `dist`, `README.md`, `LICENSE`, and `package.json`.
