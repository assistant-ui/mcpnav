import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Tool } from "@modelcontextprotocol/client";
import { NavError } from "./errors";

/** What `mcpnav <name>` shows without connecting, while fresh. */
export type Snapshot = {
  readonly at: number;
  readonly title: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly tools: readonly Tool[];
};

export type Bookmark = {
  readonly url: string;
  /** What was typed at `open`. */
  readonly input: string;
  readonly via: string;
  /** Names of the headers kept in the keychain; values never land here. */
  readonly headers: readonly string[];
  readonly snapshot: Snapshot;
};

type File = { readonly version: 1; readonly servers: Record<string, Bookmark> };

export const SNAPSHOT_TTL_MS = 10 * 60_000;

export const isFresh = (snapshot: Snapshot, now = Date.now()) =>
  now - snapshot.at < SNAPSHOT_TTL_MS;

export const defaultHome = () =>
  process.env.MCPNAV_HOME ?? join(homedir(), ".mcpnav");

/** mcpnav's own commands; a bookmark can't take their names, nor toolport's `help` and `stream`. */
export const COMMANDS = ["open", "close", "ls", "serve", "logout"];

const RESERVED = new Set([...COMMANDS, "help", "stream"]);

/** Bookmark names are short words: never a URL, a domain or a command. */
export const checkName = (name: string) => {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name))
    throw new NavError(
      `bookmark names are letters, digits, "-" and "_" (got "${name}")`,
      "usage",
    );
  if (RESERVED.has(name))
    throw new NavError(`"${name}" is a command; pick another name`, "usage");
};

/** A JSON file in mcpnav's home that only its owner can read, replaced whole on each write. */
export const jsonFile = <Shape extends { readonly version: 1 }>(
  home: string,
  name: string,
  empty: () => Shape,
) => {
  const path = join(home, name);
  return {
    path,
    read: async (): Promise<Shape> => {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
        throw error;
      }
      const file = JSON.parse(text) as Shape;
      if (file.version !== 1)
        throw new NavError(
          `${path} has version ${String(file.version)}; this mcpnav reads version 1`,
          "error",
        );
      return file;
    },
    write: async (file: Shape) => {
      await mkdir(home, { recursive: true, mode: 0o700 });
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, {
        mode: 0o600,
      });
      await rename(temp, path);
    },
  };
};

export const bookmarkStore = (home = defaultHome()) => {
  const { path, read, write } = jsonFile<File>(home, "servers.json", () => ({
    version: 1,
    servers: {},
  }));
  return {
    path,
    list: async () => (await read()).servers,
    get: async (name: string) => (await read()).servers[name],
    put: async (name: string, bookmark: Bookmark) => {
      const file = await read();
      await write({ ...file, servers: { ...file.servers, [name]: bookmark } });
    },
    remove: async (name: string) => {
      const file = await read();
      if (!(name in file.servers)) return false;
      const { [name]: _removed, ...servers } = file.servers;
      await write({ ...file, servers });
      return true;
    },
  };
};

export type BookmarkStore = ReturnType<typeof bookmarkStore>;
