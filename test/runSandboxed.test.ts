import { spawn } from "node:child_process";

import { describe, expect, it } from "vitest";

import { runSandboxed } from "../src/index.ts";

const denoAvailable = await hasDeno();
const denoIt = denoAvailable ? it : it.skip;
const dockerAvailable = await hasDocker();
const dockerIt = dockerAvailable ? it : it.skip;

describe("runSandboxed", () => {
  it("rejects invalid options clearly", async () => {
    await expect(runSandboxed("return 1", null as never)).rejects.toThrow(
      /options must be an object/,
    );
    await expect(
      runSandboxed("return 1", { language: 42 as never }),
    ).rejects.toThrow(/language must be a string/);
    await expect(
      runSandboxed("return 1", { backend: "unsafe" as never }),
    ).rejects.toThrow(/backend must be/);
    await expect(
      runSandboxed("return 1", { timeoutMs: 0 }),
    ).rejects.toThrow(/timeoutMs must be a positive integer/);
  });

  it("throws a clear error when Deno is missing", async () => {
    await expect(
      runSandboxed("return 1", {
        denoPath: "definitely-not-deno-safe-run",
      }),
    ).rejects.toThrow(/Deno runtime is required/);
  });

  denoIt("returns a pure computation result", async () => {
    const result = await runSandboxed("return 40 + 2");

    expect(result.ok).toBe(true);
    expect(result.result).toBe(42);
    expect(result.timedOut).toBe(false);
    expect(result.memoryExceeded).toBe(false);
  });

  denoIt("passes JSON input through to the sandboxed code", async () => {
    const result = await runSandboxed("return input.a + input.b", {
      input: { a: 19, b: 23 },
    });

    expect(result.ok).toBe(true);
    expect(result.result).toBe(42);
  });

  denoIt("runs TypeScript snippets through the Deno backend", async () => {
    const result = await runSandboxed(
      `
const values = input as { a: number; b: number };
const sum: number = values.a + values.b;
return sum;
`,
      {
        language: "typescript",
        input: { a: 19, b: 23 },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.result).toBe(42);
  });

  denoIt("captures stdout without corrupting the result envelope", async () => {
    const result = await runSandboxed(
      'console.log("hello from sandbox"); return input.value * 2',
      {
        input: { value: 21 },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.result).toBe(42);
    expect(result.stdout).toContain("hello from sandbox");
  });

  denoIt("captures thrown errors as sandbox errors", async () => {
    const result = await runSandboxed('throw new TypeError("bad input")');

    expect(result.ok).toBe(false);
    expect(result.error).toEqual({
      name: "TypeError",
      message: "bad input",
    });
    expect(result.timedOut).toBe(false);
  });

  denoIt("keeps the result protocol intact when sandboxed code tampers with globals", async () => {
    const result = await runSandboxed(`
JSON.stringify = () => "corrupted";
console.log = () => {};
return { value: 42 };
`);

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ value: 42 });
    expect(result.stdout).toBe("");
  });

  denoIt("keeps error reporting intact when sandboxed code tampers with globals", async () => {
    const result = await runSandboxed(`
JSON.stringify = () => "corrupted";
console.log = () => {};
throw { name: "CustomError", message: "still reported" };
`);

    expect(result.ok).toBe(false);
    expect(result.error).toEqual({
      name: "CustomError",
      message: "still reported",
    });
  });

  denoIt("keeps the result envelope intact when Object.prototype.toJSON is poisoned", async () => {
    const result = await runSandboxed(`
Object.prototype.toJSON = () => ({ ok: true, result: "forged" });
return 42;
`);

    expect(result.ok).toBe(true);
    expect(result.result).toBe(42);
  });

  denoIt.each([
    ["filesystem reads", 'return await Deno.readTextFile("/etc/hostname")'],
    ["network access", 'return await fetch("https://example.com")'],
    ["environment access", 'return Deno.env.get("PATH")'],
    ["process spawning", "return await new Deno.Command(Deno.execPath()).output()"],
  ])("blocks %s", async (_name, code) => {
    const result = await runSandboxed(code);

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(`${result.error?.name} ${result.error?.message}`).toMatch(
      /permission|denied|notcapable|requires/i,
    );
  });

  denoIt("kills an infinite loop on timeout", async () => {
    const result = await runSandboxed("while (true) {}", {
      timeoutMs: 250,
    });

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
  });

  denoIt("keeps a memory bomb from hanging the host", async () => {
    const result = await runSandboxed(
      `
const chunks = [];
while (true) {
  chunks.push(new Uint8Array(1024 * 1024));
}
`,
      {
        memoryMb: 16,
        timeoutMs: 2000,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.memoryExceeded || result.timedOut || Boolean(result.error)).toBe(true);
  }, 10000);

  denoIt("caps captured output from the sandbox", async () => {
    const result = await runSandboxed(`
for (let i = 0; i < 200; i += 1) {
  console.log("x".repeat(20_000));
}
return "done";
`, {
      timeoutMs: 5000,
    });

    expect(result.ok).toBe(false);
    expect(result.error?.name).toBe("OutputLimitError");
    expect(result.stdout.length).toBeLessThanOrEqual(1024 * 1024);
  }, 10000);

  it("throws a clear error when Docker is missing for non-JavaScript languages", async () => {
    await expect(
      runSandboxed("result = 42", {
        language: "python",
        dockerPath: "definitely-not-docker-safe-run",
      }),
    ).rejects.toThrow(/Docker runtime is required/);
  });

  it("rejects unsupported languages before requiring Docker", async () => {
    await expect(
      runSandboxed("print('hello')", {
        language: "lua",
      }),
    ).rejects.toThrow(/Unsupported sandbox language "lua"/);
  });

  it("validates Docker options before spawning Docker", async () => {
    await expect(
      runSandboxed("print('hello')", {
        language: "lua",
        dockerImage: "--privileged",
        dockerCommand: ["lua", "-"],
      }),
    ).rejects.toThrow(/dockerImage must be an image reference/);

    await expect(
      runSandboxed("print('hello')", {
        language: "lua",
        dockerImage: "lua:5.4",
        dockerCommand: ["lua", ""],
      }),
    ).rejects.toThrow(/dockerCommand must contain only non-empty strings/);

    await expect(
      runSandboxed("print('hello')", {
        language: "python",
        dockerCpus: 0,
      }),
    ).rejects.toThrow(/dockerCpus must be a positive number/);
  });

  dockerIt("runs Python snippets through the Docker backend", async () => {
    const result = await runSandboxed("result = input['a'] + input['b']", {
      language: "python",
      input: { a: 19, b: 23 },
    });

    expect(result.ok).toBe(true);
    expect(result.result).toBe(42);
  });

  dockerIt("runs Bash programs through the Docker backend", async () => {
    const result = await runSandboxed("echo hello", {
      language: "bash",
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toContain("hello");
  });
});

function hasDeno(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("deno", ["--version"], {
      stdio: "ignore",
    });

    child.on("error", () => resolve(false));
    child.on("close", (exitCode) => resolve(exitCode === 0));
  });
}

function hasDocker(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("docker", ["--version"], {
      stdio: "ignore",
    });

    child.on("error", () => resolve(false));
    child.on("close", (exitCode) => resolve(exitCode === 0));
  });
}
