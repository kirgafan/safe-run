import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { SandboxLanguage, SandboxOptions, SandboxResult } from "./types.js";

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MEMORY_MB = 128;
const DEFAULT_DOCKER_CPUS = 1;
const DEFAULT_DOCKER_PIDS_LIMIT = 64;
const DEFAULT_DOCKER_TMPFS_MB = 64;
const VERSION_TIMEOUT_MS = 3000;
const MAX_CAPTURED_OUTPUT_CHARS = 1024 * 1024;

const DOCKER_LANGUAGE_PRESETS = {
  python: {
    image: "python:3.12-alpine",
    command: ["python3", "-I", "-B", "-"],
    protocol: "envelope",
  },
  ruby: {
    image: "ruby:3.3-alpine",
    command: ["ruby", "-"],
    protocol: "envelope",
  },
  php: {
    image: "php:8.3-cli-alpine",
    command: ["php"],
    protocol: "envelope",
  },
  bash: {
    image: "bash:5.2-alpine",
    command: ["bash", "-s"],
    protocol: "exit",
  },
  go: {
    image: "golang:1.23-alpine",
    command: ["sh", "-lc", "cat > /tmp/main.go && go run /tmp/main.go"],
    protocol: "exit",
    env: { GOCACHE: "/tmp/go-cache" },
  },
  rust: {
    image: "rust:1.82-slim",
    command: [
      "sh",
      "-lc",
      "cat > /tmp/main.rs && rustc /tmp/main.rs -o /tmp/main && /tmp/main",
    ],
    protocol: "exit",
  },
  java: {
    image: "eclipse-temurin:21-jdk-alpine",
    command: [
      "sh",
      "-lc",
      "cat > /tmp/Main.java && javac -d /tmp /tmp/Main.java && java -cp /tmp Main",
    ],
    protocol: "exit",
  },
} satisfies Record<string, DockerLanguagePreset>;

interface ResultEnvelope {
  ok: boolean;
  result?: unknown;
  error?: {
    name?: unknown;
    message?: unknown;
  };
}

interface ParsedEnvelope {
  envelope?: ResultEnvelope;
  parseError?: Error;
  stdout: string;
}

interface ProcessOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  outputLimitExceeded: boolean;
  outputLimitStream?: "stdout" | "stderr";
  durationMs: number;
}

interface DockerLanguagePreset {
  image: string;
  command: string[];
  protocol: "envelope" | "exit";
  env?: Record<string, string>;
}

export async function runSandboxed(
  code: string,
  options: SandboxOptions = {},
): Promise<SandboxResult> {
  if (typeof code !== "string") {
    throw new TypeError("runSandboxed code must be a string.");
  }
  if (!options || typeof options !== "object") {
    throw new TypeError("runSandboxed options must be an object when provided.");
  }

  const timeoutMs = positiveIntegerOption(
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    "timeoutMs",
  );
  const memoryMb = positiveIntegerOption(
    options.memoryMb ?? DEFAULT_MEMORY_MB,
    "memoryMb",
  );
  const language = normalizeLanguage(options.language);
  const backend = normalizeBackend(options.backend);

  if (isDenoLanguage(language)) {
    if (backend === "docker") {
      return runDockerSandboxed(code, options, language, timeoutMs, memoryMb);
    }

    return runDenoSandboxed(code, options, language, timeoutMs, memoryMb);
  }

  if (backend === "deno") {
    throw new Error(
      `Deno backend only supports "javascript" and "typescript". Use backend: "docker" for "${language}".`,
    );
  }

  return runDockerSandboxed(code, options, language, timeoutMs, memoryMb);
}

async function runDenoSandboxed(
  code: string,
  options: SandboxOptions,
  language: "javascript" | "typescript",
  timeoutMs: number,
  memoryMb: number,
): Promise<SandboxResult> {
  const denoPath = options.denoPath ?? "deno";
  assertStringOption(denoPath, "denoPath");
  const denoExecutable = await resolveExecutable(
    denoPath,
    "Deno",
    denoRequiredError,
  );
  await assertExecutableAvailable(denoExecutable, denoPath, denoRequiredError);

  const nonce = makeNonce();
  const program = language === "typescript"
    ? buildDenoTypeScriptProgram(code, options.input ?? null, nonce)
    : buildDenoJavaScriptProgram(code, options.input ?? null, nonce);
  const processResult = await executeProcess({
    executable: denoExecutable,
    args: [
      "run",
      "--no-prompt",
      `--ext=${language === "typescript" ? "ts" : "js"}`,
      `--v8-flags=--max-old-space-size=${memoryMb}`,
      "-",
    ],
    env: {},
    stdin: program,
    timeoutMs,
  });

  return protocolResultFromProcess(processResult, nonce, timeoutMs);
}

async function runDockerSandboxed(
  code: string,
  options: SandboxOptions,
  language: SandboxLanguage,
  timeoutMs: number,
  memoryMb: number,
): Promise<SandboxResult> {
  const preset = dockerPresetFor(language, options);
  const dockerPath = options.dockerPath ?? "docker";
  assertStringOption(dockerPath, "dockerPath");
  const dockerCpus = positiveNumberOption(
    options.dockerCpus ?? DEFAULT_DOCKER_CPUS,
    "dockerCpus",
  );
  const dockerPidsLimit = positiveIntegerOption(
    options.dockerPidsLimit ?? DEFAULT_DOCKER_PIDS_LIMIT,
    "dockerPidsLimit",
  );
  const dockerTmpfsMb = positiveIntegerOption(
    options.dockerTmpfsMb ?? DEFAULT_DOCKER_TMPFS_MB,
    "dockerTmpfsMb",
  );
  const dockerExecutable = await resolveExecutable(
    dockerPath,
    "Docker",
    dockerRequiredError,
  );
  await assertExecutableAvailable(dockerExecutable, dockerPath, dockerRequiredError);

  const nonce = makeNonce();
  const containerName = `safe-run-${randomBytes(12).toString("hex")}`;
  const inputJson = stringifyForProgram(options.input ?? null, "input");
  const stdin = dockerStdinForPreset(preset, code, options.input ?? null, nonce);
  const env = {
    SAFE_RUN_INPUT: inputJson,
    ...(preset.env ?? {}),
  };
  const processResult = await executeProcess({
    executable: dockerExecutable,
    args: [
      "run",
      "--rm",
      "-i",
      "--pull=never",
      "--name",
      containerName,
      "--network",
      "none",
      "--memory",
      `${memoryMb}m`,
      "--pids-limit",
      String(dockerPidsLimit),
      "--cpus",
      String(dockerCpus),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--tmpfs",
      `/tmp:rw,nosuid,size=${dockerTmpfsMb}m,mode=1777`,
      "--workdir",
      "/tmp",
      ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      preset.image,
      ...preset.command,
    ],
    env: {},
    stdin,
    timeoutMs,
    onForceKill: () => {
      killDockerContainer(dockerExecutable, containerName);
    },
  });

  if (preset.protocol === "envelope") {
    return protocolResultFromProcess(processResult, nonce, timeoutMs);
  }

  return exitResultFromProcess(processResult, timeoutMs);
}

function buildDenoJavaScriptProgram(
  code: string,
  input: unknown,
  nonce: string,
): string {
  return buildDenoProgram(
    `const fn = new AsyncFunction("input", __CODE__);
const result = await fn(__INPUT__);`,
    code,
    input,
    nonce,
  );
}

function buildDenoTypeScriptProgram(
  code: string,
  input: unknown,
  nonce: string,
): string {
  return buildDenoProgram(
    `const moduleSource = "export default async function(input: unknown) {\\n" + __CODE__ + "\\n}";
const moduleUrl = "data:text/typescript;charset=utf-8," + __ENCODE_URI_COMPONENT__(moduleSource);
const mod = await import(moduleUrl);
if (typeof mod.default !== "function") {
  throw new Error("TypeScript sandbox module did not export a callable default function.");
}
const result = await mod.default(__INPUT__);`,
    code,
    input,
    nonce,
  );
}

function buildDenoProgram(
  executionBlock: string,
  code: string,
  input: unknown,
  nonce: string,
): string {
  const serializedCode = JSON.stringify(code);
  const serializedInput = stringifyForProgram(input, "input");
  const serializedNonce = JSON.stringify(nonce);

  return `const __CODE__ = ${serializedCode};
const __INPUT__ = ${serializedInput};
const __NONCE__ = ${serializedNonce};
const __JSON_STRINGIFY__ = JSON.stringify.bind(JSON);
const __CONSOLE_LOG__ = console.log.bind(console);
const __OBJECT_CREATE__ = Object.create.bind(Object);
const __STRING__ = String;
const __ENCODE_URI_COMPONENT__ = encodeURIComponent;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function __makeEnvelope__(ok, value) {
  const envelope = __OBJECT_CREATE__(null);
  envelope.ok = ok;
  if (ok) {
    envelope.result = value;
  } else {
    envelope.error = value;
  }
  return envelope;
}

function __readErrorField__(error, field) {
  try {
    return error && typeof error === "object" ? error[field] : undefined;
  } catch {
    return undefined;
  }
}

function __normalizeError__(error) {
  const normalized = __OBJECT_CREATE__(null);
  const name = __readErrorField__(error, "name");
  const message = __readErrorField__(error, "message");
  normalized.name = typeof name === "string" && name ? name : "Error";
  normalized.message = typeof message === "string" ? message : __STRING__(error);
  return normalized;
}

(async () => {
  try {
    ${executionBlock}
    __CONSOLE_LOG__(__NONCE__ + __JSON_STRINGIFY__(__makeEnvelope__(true, result)));
  } catch (e) {
    __CONSOLE_LOG__(__NONCE__ + __JSON_STRINGIFY__(
      __makeEnvelope__(false, __normalizeError__(e)),
    ));
  }
})();
`;
}

function dockerPresetFor(
  language: SandboxLanguage,
  options: SandboxOptions,
): DockerLanguagePreset {
  if (options.dockerImage && options.dockerCommand) {
    validateDockerImage(options.dockerImage);
    validateDockerCommand(options.dockerCommand);
    return {
      image: options.dockerImage,
      command: options.dockerCommand,
      protocol: "exit",
    };
  }

  const preset = isDockerPresetLanguage(language)
    ? DOCKER_LANGUAGE_PRESETS[language]
    : undefined;
  if (!preset) {
    if (options.dockerImage) {
      validateDockerImage(options.dockerImage);
      validateDockerCommand(options.dockerCommand ?? []);
      return {
        image: options.dockerImage,
        command: options.dockerCommand ?? [],
        protocol: "exit",
      };
    }

    throw new Error(
      `Unsupported sandbox language "${language}". Supported built-ins: ${supportedLanguageList()}. For another language, pass dockerImage and dockerCommand.`,
    );
  }

  return {
    ...preset,
    image: validateDockerImage(options.dockerImage ?? preset.image),
    command: validateDockerCommand(options.dockerCommand ?? preset.command),
  };
}

function dockerStdinForPreset(
  preset: DockerLanguagePreset,
  code: string,
  input: unknown,
  nonce: string,
): string {
  if (preset.protocol === "exit") {
    return code;
  }

  if (preset.command[0]?.includes("python")) {
    return buildPythonProgram(code, input, nonce);
  }

  if (preset.command[0]?.includes("ruby")) {
    return buildRubyProgram(code, input, nonce);
  }

  if (preset.command[0]?.includes("php")) {
    return buildPhpProgram(code, input, nonce);
  }

  return code;
}

function buildPythonProgram(code: string, input: unknown, nonce: string): string {
  return `import json as __json
import sys as __sys

__code = ${pythonStringLiteral(code)}
__input = __json.loads(${pythonStringLiteral(stringifyForProgram(input, "input"))})
__nonce = ${pythonStringLiteral(nonce)}
__write = __sys.__stdout__.write
__dumps = __json.dumps
__globals = {"__builtins__": __builtins__, "input": __input}

try:
    exec(__code, __globals)
    __result = __globals.get("result", None)
    __write(__nonce + __dumps({"ok": True, "result": __result}, separators=(",", ":")) + "\\n")
except BaseException as e:
    __write(__nonce + __dumps({
        "ok": False,
        "error": {
            "name": type(e).__name__,
            "message": str(e),
        },
    }, separators=(",", ":")) + "\\n")
`;
}

function buildRubyProgram(code: string, input: unknown, nonce: string): string {
  return `require "json"

__code = ${JSON.stringify(code)}
input = JSON.parse(${JSON.stringify(stringifyForProgram(input, "input"))})
__nonce = ${JSON.stringify(nonce)}
result = nil

begin
  eval(__code, binding, "safe_run.rb")
  STDOUT.write(__nonce + JSON.generate({ ok: true, result: result }) + "\\n")
rescue Exception => e
  STDOUT.write(__nonce + JSON.generate({
    ok: false,
    error: { name: e.class.name, message: e.message },
  }) + "\\n")
end
`;
}

function buildPhpProgram(code: string, input: unknown, nonce: string): string {
  return `<?php
$__code = ${phpStringLiteral(code)};
$input = json_decode(${phpStringLiteral(stringifyForProgram(input, "input"))}, true);
$__nonce = ${phpStringLiteral(nonce)};
$result = null;

try {
    eval($__code);
    echo $__nonce . json_encode(["ok" => true, "result" => $result]) . PHP_EOL;
} catch (Throwable $e) {
    echo $__nonce . json_encode([
        "ok" => false,
        "error" => ["name" => get_class($e), "message" => $e->getMessage()],
    ]) . PHP_EOL;
}
`;
}

function protocolResultFromProcess(
  processResult: ProcessOutput,
  nonce: string,
  timeoutMs: number,
): SandboxResult {
  const parsed = parseEnvelope(processResult.stdout, nonce);
  const userStdout = parsed?.stdout ?? processResult.stdout;

  if (processResult.timedOut) {
    return {
      ok: false,
      stdout: userStdout,
      stderr: processResult.stderr,
      error: {
        name: "TimeoutError",
        message: `Sandbox timed out after ${timeoutMs}ms.`,
      },
      timedOut: true,
      memoryExceeded: false,
      durationMs: processResult.durationMs,
    };
  }

  if (processResult.outputLimitExceeded) {
    return {
      ok: false,
      stdout: userStdout,
      stderr: processResult.stderr,
      error: {
        name: "OutputLimitError",
        message: `Sandbox exceeded the ${processResult.outputLimitStream ?? "output"} capture limit of ${MAX_CAPTURED_OUTPUT_CHARS} characters.`,
      },
      timedOut: false,
      memoryExceeded: false,
      durationMs: processResult.durationMs,
    };
  }

  if (parsed?.envelope) {
    return fromEnvelope(parsed.envelope, {
      durationMs: processResult.durationMs,
      stderr: processResult.stderr,
      stdout: parsed.stdout,
    });
  }

  if (parsed?.parseError) {
    return {
      ok: false,
      stdout: parsed.stdout,
      stderr: processResult.stderr,
      error: {
        name: "ProtocolError",
        message: `Sandbox returned an invalid result envelope: ${parsed.parseError.message}`,
      },
      timedOut: false,
      memoryExceeded: false,
      durationMs: processResult.durationMs,
    };
  }

  const memoryExceeded = processIndicatesMemoryExceeded(processResult);
  return {
    ok: false,
    stdout: processResult.stdout,
    stderr: processResult.stderr,
    error: {
      name: memoryExceeded ? "MemoryExceededError" : "SandboxError",
      message: processResult.stderr.trim() || "Sandbox exited without a result envelope.",
    },
    timedOut: false,
    memoryExceeded,
    durationMs: processResult.durationMs,
  };
}

function exitResultFromProcess(
  processResult: ProcessOutput,
  timeoutMs: number,
): SandboxResult {
  if (processResult.timedOut) {
    return {
      ok: false,
      stdout: processResult.stdout,
      stderr: processResult.stderr,
      error: {
        name: "TimeoutError",
        message: `Sandbox timed out after ${timeoutMs}ms.`,
      },
      timedOut: true,
      memoryExceeded: false,
      durationMs: processResult.durationMs,
    };
  }

  if (processResult.outputLimitExceeded) {
    return {
      ok: false,
      stdout: processResult.stdout,
      stderr: processResult.stderr,
      error: {
        name: "OutputLimitError",
        message: `Sandbox exceeded the ${processResult.outputLimitStream ?? "output"} capture limit of ${MAX_CAPTURED_OUTPUT_CHARS} characters.`,
      },
      timedOut: false,
      memoryExceeded: false,
      durationMs: processResult.durationMs,
    };
  }

  const memoryExceeded = processIndicatesMemoryExceeded(processResult);
  if (processResult.exitCode === 0) {
    return {
      ok: true,
      stdout: processResult.stdout,
      stderr: processResult.stderr,
      timedOut: false,
      memoryExceeded: false,
      durationMs: processResult.durationMs,
    };
  }

  return {
    ok: false,
    stdout: processResult.stdout,
    stderr: processResult.stderr,
    error: {
      name: memoryExceeded ? "MemoryExceededError" : "SandboxError",
      message: processResult.stderr.trim()
        || `Sandbox exited with code ${processResult.exitCode ?? "unknown"}.`,
    },
    timedOut: false,
    memoryExceeded,
    durationMs: processResult.durationMs,
  };
}

function executeProcess(args: {
  executable: string;
  args: string[];
  env: Record<string, string>;
  stdin: string;
  timeoutMs: number;
  onForceKill?: () => void;
}): Promise<ProcessOutput> {
  const startedAt = performance.now();

  return new Promise((resolve, reject) => {
    const child = spawn(args.executable, args.args, {
      env: args.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let outputLimitExceeded = false;
    let outputLimitStream: "stdout" | "stderr" | undefined;
    let settled = false;

    const forceKill = () => {
      args.onForceKill?.();
      child.kill("SIGKILL");
    };

    const finish = (result: ProcessOutput) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      forceKill();
    }, args.timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = appendCapturedOutput(stdout, chunk);
      if (!outputLimitExceeded && stdout.length >= MAX_CAPTURED_OUTPUT_CHARS) {
        outputLimitExceeded = true;
        outputLimitStream = "stdout";
        forceKill();
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = appendCapturedOutput(stderr, chunk);
      if (!outputLimitExceeded && stderr.length >= MAX_CAPTURED_OUTPUT_CHARS) {
        outputLimitExceeded = true;
        outputLimitStream = "stderr";
        forceKill();
      }
    });
    child.stdin.on("error", () => {
      // The child may exit before stdin finishes after a crash or timeout.
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      fail(error);
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      finish({
        stdout,
        stderr,
        exitCode,
        signal,
        timedOut,
        outputLimitExceeded,
        outputLimitStream,
        durationMs: Math.max(0, performance.now() - startedAt),
      });
    });

    child.stdin.end(args.stdin, "utf8");
  });
}

function appendCapturedOutput(current: string, chunk: string): string {
  if (current.length >= MAX_CAPTURED_OUTPUT_CHARS) {
    return current;
  }

  const remaining = MAX_CAPTURED_OUTPUT_CHARS - current.length;
  return current + chunk.slice(0, remaining);
}

function fromEnvelope(
  envelope: ResultEnvelope,
  output: Pick<SandboxResult, "durationMs" | "stderr" | "stdout">,
): SandboxResult {
  if (envelope.ok) {
    return {
      ok: true,
      result: envelope.result,
      stdout: output.stdout,
      stderr: output.stderr,
      timedOut: false,
      memoryExceeded: false,
      durationMs: output.durationMs,
    };
  }

  return {
    ok: false,
    stdout: output.stdout,
    stderr: output.stderr,
    error: normalizeEnvelopeError(envelope.error),
    timedOut: false,
    memoryExceeded: false,
    durationMs: output.durationMs,
  };
}

function parseEnvelope(stdout: string, nonce: string): ParsedEnvelope | undefined {
  let searchFrom = 0;

  while (searchFrom < stdout.length) {
    const markerIndex = stdout.indexOf(nonce, searchFrom);
    if (markerIndex === -1) {
      return undefined;
    }

    const lineStart = stdout.lastIndexOf("\n", markerIndex - 1) + 1;
    if (lineStart !== markerIndex) {
      searchFrom = markerIndex + nonce.length;
      continue;
    }

    const newlineIndex = stdout.indexOf("\n", markerIndex);
    const lineEnd = newlineIndex === -1 ? stdout.length : newlineIndex;
    const afterEnvelopeStart = newlineIndex === -1 ? lineEnd : newlineIndex + 1;
    const rawEnvelope = stdout
      .slice(markerIndex + nonce.length, lineEnd)
      .replace(/\r$/, "");
    const userStdout = stdout.slice(0, lineStart) + stdout.slice(afterEnvelopeStart);

    try {
      const envelope = JSON.parse(rawEnvelope) as ResultEnvelope;
      return { envelope, stdout: userStdout };
    } catch (error) {
      return {
        parseError: error instanceof Error ? error : new Error(String(error)),
        stdout: userStdout,
      };
    }
  }

  return undefined;
}

async function assertExecutableAvailable(
  executable: string,
  requestedPath: string,
  errorFactory: (requestedPath: string, detail?: string) => Error,
): Promise<void> {
  const result = await runVersionCheck(executable);
  if (result.exitCode !== 0) {
    throw errorFactory(requestedPath, result.stderr);
  }
}

function runVersionCheck(
  executable: string,
): Promise<{ exitCode: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--version"], {
      env: {},
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderr = "";
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ exitCode, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(124);
    }, VERSION_TIMEOUT_MS);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      finish(exitCode);
    });
  });
}

async function resolveExecutable(
  executablePath: string,
  runtimeName: string,
  errorFactory: (requestedPath: string, detail?: string) => Error,
): Promise<string> {
  if (hasPathSeparator(executablePath)) {
    try {
      await access(executablePath, constants.X_OK);
      return executablePath;
    } catch {
      throw errorFactory(executablePath);
    }
  }

  const candidates = executableCandidates(executablePath);
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH.
    }
  }

  throw errorFactory(
    executablePath,
    `${runtimeName} executable was not found on PATH.`,
  );
}

function executableCandidates(command: string): string[] {
  const pathValue = process.env.PATH ?? "";
  const directories = pathValue.split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];

  return directories.flatMap((directory) =>
    extensions.map((extension) => path.join(directory, `${command}${extension}`)),
  );
}

function hasPathSeparator(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function denoRequiredError(denoPath: string, detail?: string): Error {
  const extra = detail?.trim() ? `\n\nDeno reported:\n${detail.trim()}` : "";
  return new Error(
    `Deno runtime is required for JavaScript and TypeScript sandboxes. Install Deno from https://deno.com/ or with "curl -fsSL https://deno.land/install.sh | sh", then make sure "${denoPath}" is available on PATH or pass options.denoPath.${extra}`,
  );
}

function dockerRequiredError(dockerPath: string, detail?: string): Error {
  const extra = detail?.trim() ? `\n\nDocker reported:\n${detail.trim()}` : "";
  return new Error(
    `Docker runtime is required for non-JavaScript language sandboxes. Install Docker, make sure "${dockerPath}" is available on PATH or pass options.dockerPath, and pre-pull the language image before running code.${extra}`,
  );
}

function stringifyForProgram(value: unknown, label: string): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? "null" : serialized;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new TypeError(`${label} must be JSON-serializable: ${message}`);
  }
}

function positiveIntegerOption(value: number, optionName: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${optionName} must be a positive integer.`);
  }

  return value;
}

function positiveNumberOption(value: number, optionName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${optionName} must be a positive number.`);
  }

  return value;
}

function assertStringOption(value: unknown, optionName: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${optionName} must be a non-empty string.`);
  }
}

function normalizeEnvelopeError(error: ResultEnvelope["error"]): {
  name: string;
  message: string;
} {
  if (!error || typeof error !== "object") {
    return {
      name: "Error",
      message: "Sandboxed code failed.",
    };
  }

  return {
    name: typeof error.name === "string" && error.name ? error.name : "Error",
    message: typeof error.message === "string" ? error.message : String(error.message),
  };
}

function normalizeLanguage(language: SandboxOptions["language"]): SandboxLanguage {
  if (language !== undefined && typeof language !== "string") {
    throw new TypeError("language must be a string.");
  }

  const normalized = (language ?? "javascript").toLowerCase();
  switch (normalized) {
    case "js":
    case "node":
      return "javascript";
    case "ts":
      return "typescript";
    case "py":
    case "python3":
      return "python";
    case "sh":
    case "shell":
      return "bash";
    default:
      return normalized as SandboxLanguage;
  }
}

function normalizeBackend(backend: SandboxOptions["backend"]): SandboxOptions["backend"] {
  if (backend === undefined) {
    return "auto";
  }
  if (backend !== "auto" && backend !== "deno" && backend !== "docker") {
    throw new TypeError('backend must be "auto", "deno", or "docker".');
  }

  return backend;
}

function isDenoLanguage(
  language: SandboxLanguage,
): language is "javascript" | "typescript" {
  return language === "javascript" || language === "typescript";
}

function isDockerPresetLanguage(
  language: SandboxLanguage,
): language is keyof typeof DOCKER_LANGUAGE_PRESETS {
  return Object.prototype.hasOwnProperty.call(DOCKER_LANGUAGE_PRESETS, language);
}

function makeNonce(): string {
  return `__SAFE_RUN_RESULT_${randomBytes(24).toString("hex")}__`;
}

function supportedLanguageList(): string {
  return [
    "javascript",
    "typescript",
    ...Object.keys(DOCKER_LANGUAGE_PRESETS),
  ].join(", ");
}

function validateDockerImage(image: string): string {
  assertStringOption(image, "dockerImage");
  if (image.startsWith("-")) {
    throw new Error("dockerImage must be an image reference, not a Docker CLI flag.");
  }

  return image;
}

function validateDockerCommand(command: string[]): string[] {
  if (!Array.isArray(command)) {
    throw new TypeError("dockerCommand must be an array of strings.");
  }
  for (const part of command) {
    if (typeof part !== "string" || part.length === 0) {
      throw new TypeError("dockerCommand must contain only non-empty strings.");
    }
  }

  return command;
}

function processIndicatesMemoryExceeded(processResult: ProcessOutput): boolean {
  return processResult.exitCode === 137
    || processResult.signal === "SIGKILL"
    || mentionsOutOfMemory(processResult.stderr);
}

function mentionsOutOfMemory(stderr: string): boolean {
  return /out of memory|heap out of memory|allocation failed|v8.*heap|oom/i.test(stderr);
}

function killDockerContainer(dockerExecutable: string, containerName: string): void {
  const child = spawn(dockerExecutable, ["kill", containerName], {
    env: {},
    stdio: "ignore",
  });
  child.on("error", () => {
    // Best-effort cleanup only.
  });
}

function pythonStringLiteral(value: string): string {
  return JSON.stringify(value);
}

function phpStringLiteral(value: string): string {
  return JSON.stringify(value);
}
