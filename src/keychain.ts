import { execFile, spawn } from "node:child_process";
import { NavError } from "./errors";

const SECURITY = "/usr/bin/security";
const SERVICE = "mcpnav";
const NOT_FOUND = 44;

/** Where a bookmark's headers live: the macOS keychain, never servers.json. */
export type Secrets = {
  get(name: string): Promise<Record<string, string> | undefined>;
  set(name: string, headers: Record<string, string>): Promise<void>;
  delete(name: string): Promise<void>;
};

const requireMac = () => {
  if (process.platform !== "darwin")
    throw new NavError(
      "headers are stored in the macOS keychain, which this system lacks",
      "error",
    );
};

const run = (args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(SECURITY, args, (error, stdout, stderr) =>
      resolve({
        code: error ? Number(error.code ?? 1) : 0,
        stdout,
        stderr,
      }),
    );
  });

/** Runs one `security -i` command, so a secret never appears in argv. */
const runInteractive = (line: string) =>
  new Promise<{ code: number; stderr: string }>((resolve, reject) => {
    const child = spawn(SECURITY, ["-i"], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
    child.stdin.on("error", reject);
    child.stdin.end(`${line}\n`);
  });

const quote = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

/** JSON with every non-ASCII character escaped: `security -w` prints non-ASCII passwords as hex. */
const asciiJson = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** The keychain through the `security` CLI; `keychain` names a keychain file instead of the default one. */
export const keychainSecrets = (keychain?: string): Secrets => {
  const target = keychain === undefined ? [] : [keychain];
  return {
    async get(name) {
      requireMac();
      const { code, stdout, stderr } = await run([
        "find-generic-password",
        "-s",
        SERVICE,
        "-a",
        name,
        "-w",
        ...target,
      ]);
      if (code === NOT_FOUND) return undefined;
      if (code !== 0)
        throw new NavError(
          `keychain read for "${name}" failed: ${stderr.trim()}`,
          "error",
        );
      return JSON.parse(stdout.trim()) as Record<string, string>;
    },
    async set(name, headers) {
      requireMac();
      const hex = Buffer.from(asciiJson(headers)).toString("hex");
      const { code, stderr } = await runInteractive(
        [
          "add-generic-password",
          "-U",
          "-s",
          SERVICE,
          "-a",
          quote(name),
          "-l",
          quote(`mcpnav ${name}`),
          "-X",
          hex,
          ...target.map(quote),
        ].join(" "),
      );
      if (code !== 0)
        throw new NavError(
          `keychain write for "${name}" failed: ${stderr.trim()}`,
          "error",
        );
    },
    async delete(name) {
      requireMac();
      const { code, stderr } = await run([
        "delete-generic-password",
        "-s",
        SERVICE,
        "-a",
        name,
        ...target,
      ]);
      if (code !== 0 && code !== NOT_FOUND)
        throw new NavError(
          `keychain delete for "${name}" failed: ${stderr.trim()}`,
          "error",
        );
    },
  };
};
