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
  | (string & {});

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
  error?: {
    name: string;
    message: string;
  };
  timedOut: boolean;
  memoryExceeded: boolean;
  durationMs: number;
}
