import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool } from "toolport";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli";
import type { Secrets } from "../src/keychain";
import type { Nav } from "../src/nav";
import { resolve } from "../src/resolve";
import { oauthStore } from "../src/oauth";
import { navToolkit } from "../src/serve";
import { bookmarkStore } from "../src/store";
import { json, mcp, secureMcp, serveFixture } from "./fixture";

const memorySecrets = () => {
  const saved = new Map<string, Record<string, string>>();
  const secrets: Secrets = {
    get: async (name) => saved.get(name),
    set: async (name, headers) => void saved.set(name, headers),
    delete: async (name) => void saved.delete(name),
  };
  return { saved, secrets };
};

let home: string;
let nav: Nav;
let saved: Map<string, Record<string, string>>;
const stops: (() => Promise<void>)[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "mcpnav-"));
  const memory = memorySecrets();
  saved = memory.saved;
  nav = {
    store: bookmarkStore(home),
    secrets: memory.secrets,
    oauth: oauthStore(home),
  };
});

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await rm(home, { recursive: true, force: true });
});

const fixture = async (
  routes: Parameters<typeof serveFixture>[0],
): Promise<string> => {
  const server = await serveFixture(routes);
  stops.push(server.close);
  return server.origin;
};

const run = async (argv: string[], stdin?: string) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(nav, {
    argv,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...(stdin !== undefined ? { readStdin: async () => stdin } : {}),
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
};

const cli = (...argv: string[]) => run(argv);

describe("resolve", () => {
  it("takes a URL that is itself an endpoint, with the card at <endpoint>/server-card", async () => {
    const origin = await fixture(() => ({
      "/api/mcp": mcp,
      "/api/mcp/server-card": json({ name: "x/echo", title: "Echo Card" }),
    }));
    const { connection, via, card } = await resolve(`${origin}/api/mcp`);
    await connection.close();
    expect({ url: connection.url, via, card }).toEqual({
      url: `${origin}/api/mcp`,
      via: "endpoint",
      card: { name: "x/echo", title: "Echo Card" },
    });
  });

  it("finds the server in /.well-known/mcp.json, skipping other transports", async () => {
    const origin = await fixture((origin) => ({
      "/.well-known/mcp.json": json({
        servers: [
          { name: "old", url: `${origin}/sse`, transport: "sse" },
          {
            name: "x/echo",
            title: "Echo",
            description: "Says it back.",
            url: `${origin}/somewhere`,
            transport: "streamable-http",
          },
        ],
      }),
      "/somewhere": mcp,
    }));
    const { connection, via, card } = await resolve(origin);
    await connection.close();
    expect({ url: connection.url, via, card }).toEqual({
      url: `${origin}/somewhere`,
      via: "mcp.json",
      card: { name: "x/echo", title: "Echo", description: "Says it back." },
    });
  });

  it("follows /.well-known/ai-catalog.json to a linked server card, and an inline one", async () => {
    const origin = await fixture((origin) => ({
      "/.well-known/ai-catalog.json": json({
        specVersion: "1.0",
        entries: [
          { identifier: "x", type: "application/other", url: `${origin}/x` },
          {
            identifier: "urn:air:test:mcp:echo",
            type: "application/mcp-server-card+json",
            url: `${origin}/card`,
          },
        ],
      }),
      "/card": json({
        name: "x/echo",
        title: "Linked",
        remotes: [
          { type: "streamable-http", url: `${origin}/{tenant}/mcp` },
          { type: "streamable-http", url: `${origin}/mcp-here` },
        ],
      }),
      "/mcp-here": mcp,
    }));
    const linked = await resolve(origin);
    await linked.connection.close();
    expect([linked.connection.url, linked.via, linked.card.title]).toEqual([
      `${origin}/mcp-here`,
      "ai-catalog.json",
      "Linked",
    ]);

    const inline = await fixture((origin) => ({
      "/.well-known/ai-catalog.json": json({
        entries: [
          {
            identifier: "urn:air:test:mcp:echo",
            type: "application/mcp-server-card+json",
            data: {
              name: "x/echo",
              title: "Inline",
              remotes: [{ type: "streamable-http", url: `${origin}/mcp` }],
            },
          },
        ],
      }),
      "/mcp": mcp,
    }));
    const embedded = await resolve(inline);
    await embedded.connection.close();
    expect([embedded.via, embedded.card.title]).toEqual([
      "ai-catalog.json",
      "Inline",
    ]);
  });

  it("reads a URL that is a server card", async () => {
    const origin = await fixture((origin) => ({
      "/card.json": json({
        name: "x/echo",
        title: "Card",
        remotes: [{ type: "streamable-http", url: `${origin}/rpc` }],
      }),
      "/rpc": mcp,
    }));
    const { connection, via } = await resolve(`${origin}/card.json`);
    await connection.close();
    expect([connection.url, via]).toEqual([`${origin}/rpc`, "server-card"]);
  });

  it("falls back to <origin>/mcp, ignoring an HTML page at a well-known path", async () => {
    const origin = await fixture(() => ({
      "/.well-known/mcp.json": () =>
        new Response("<html></html>", {
          headers: { "content-type": "text/html" },
        }),
      "/mcp": mcp,
    }));
    const { connection, via } = await resolve(origin);
    await connection.close();
    expect([connection.url, via]).toEqual([`${origin}/mcp`, "direct"]);
  });

  it("names every place it tried when nothing answers", async () => {
    const origin = await fixture(() => ({}));
    await expect(resolve(origin)).rejects.toThrow(
      `no MCP server found at ${origin}; tried:\n` +
        `  ${origin}/.well-known/mcp.json (HTTP 404)\n` +
        `  ${origin}/.well-known/ai-catalog.json (HTTP 404)\n` +
        `  ${origin}/mcp (HTTP 404)\n` +
        `  ${origin}/ (HTTP 404)`,
    );
  });

  it("names each server when a domain lists several", async () => {
    const origin = await fixture((origin) => ({
      "/.well-known/mcp.json": json({
        servers: [
          { title: "One", url: `${origin}/one` },
          { title: "Two", url: `${origin}/two` },
        ],
      }),
    }));
    await expect(resolve(origin)).rejects.toThrow(
      `${origin}/.well-known/mcp.json lists 2 MCP servers; open one by its URL:\n` +
        `  One  ${origin}/one\n  Two  ${origin}/two`,
    );
  });

  it("stops at a 401 with the --header-file way in", async () => {
    const origin = await fixture(() => ({ "/mcp": secureMcp }));
    await expect(resolve(`${origin}/mcp`)).rejects.toThrow(
      `${origin}/mcp needs sign-in (401); open it with a token: ` +
        `mcpnav open <name> ${origin}/mcp --header-file <path|->, with a line "Authorization: Bearer <token>"`,
    );
  });
});

describe("cli", () => {
  it("opens a server under its title, lists it, browses it from the snapshot, and closes it", async () => {
    const origin = await fixture((origin) => ({
      "/.well-known/mcp.json": json({
        servers: [
          {
            title: "Echo Server",
            description: "Says it back.",
            url: `${origin}/mcp`,
          },
        ],
      }),
      "/mcp": mcp,
    }));
    const opened = await cli("open", origin.replace("http://", ""));
    expect(opened.code).toBe(1);
    expect(opened.stderr).toContain("no MCP server found"); // a bare domain is https

    expect(await cli("open", origin)).toEqual({
      code: 0,
      stdout: [
        `opened "echo-server"`,
        "",
        `Echo Server  ${origin}/mcp`,
        "Says it back.",
        "",
        "tools (4):",
        "  echo       Says it back.",
        "  notes add  Adds a note.",
        "  login      Takes a secret.",
        "  fail       Always fails.",
        "",
        "mcpnav echo-server <tool> --help              its flags",
        "mcpnav echo-server <tool> [--flag value ...]  call it",
      ].join("\n"),
      stderr: "",
    });
    expect((await cli("ls")).stdout).toBe(
      `echo-server  Echo Server  ${origin}/mcp`,
    );
    expect(JSON.parse((await cli("ls", "--json")).stdout)).toEqual({
      "echo-server": { url: `${origin}/mcp`, title: "Echo Server" },
    });

    await stops.pop()!();
    const browsed = await cli("echo-server");
    expect(browsed.code).toBe(0);
    expect(browsed.stdout).toContain("notes add  Adds a note.");

    expect(await cli("close", "echo-server")).toEqual({
      code: 0,
      stdout: `closed "echo-server"`,
      stderr: "",
    });
    expect(await cli("echo-server")).toEqual({
      code: 2,
      stdout: "",
      stderr:
        'mcpnav: no bookmark "echo-server"; none are open. Open it with: mcpnav open echo-server <url>',
    });
  });

  it("refreshes a stale snapshot from the server", async () => {
    const origin = await fixture(() => ({ "/mcp": mcp }));
    expect((await cli("open", "e", `${origin}/mcp`)).code).toBe(0);
    const path = join(home, "servers.json");
    const file = JSON.parse(await readFile(path, "utf8"));
    file.servers.e.snapshot.at = 0;
    file.servers.e.snapshot.tools = [];
    await writeFile(path, JSON.stringify(file));
    expect((await cli("e")).stdout).toContain("tools (4):");
    const refreshed = JSON.parse(await readFile(path, "utf8"));
    expect(refreshed.servers.e.snapshot.tools).toHaveLength(4);
    expect(refreshed.servers.e.snapshot.at).toBeGreaterThan(0);
  });

  it("calls tools with flags and --input, on a bookmark or an inline URL", async () => {
    const origin = await fixture(() => ({ "/mcp": mcp }));
    await cli("open", "e", `${origin}/mcp`);
    expect(await cli("e", "echo", "--text", "hi", "--times", "2")).toEqual({
      code: 0,
      stdout: "hi hi",
      stderr: "",
    });
    expect((await cli("e", "echo", "--text", "hi", "--loud")).stdout).toBe(
      "HI",
    );
    expect(
      (await cli("e", "echo", "--input", '{"text":"yo","times":3}')).stdout,
    ).toBe("yo yo yo");
    // values go through as typed: no key=value or JSON rewriting
    expect((await cli("e", "echo", "--text", "x=1")).stdout).toBe("x=1");
    expect((await cli("e", "echo", "--text", "a=1,b=2")).stdout).toBe(
      "a=1,b=2",
    );
    expect((await cli("e", "echo", "--text", '{"not":"input"}')).stdout).toBe(
      '{"not":"input"}',
    );
    expect((await cli("e", "notes", "add", "--body", "milk")).stdout).toBe(
      "added: milk",
    );
    expect(
      await cli(`${origin}/mcp`, "echo", "--text", "hi", "--json"),
    ).toEqual({
      code: 0,
      stdout: '{"said":"hi","times":1}',
      stderr: "",
    });
  });

  it("generates a tool's --help from its input schema", async () => {
    const origin = await fixture(() => ({ "/mcp": mcp }));
    await cli("open", "e", `${origin}/mcp`);
    const help = await cli("e", "echo", "--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("usage: mcpnav e echo [flags]");
    expect(help.stdout).toMatch(/--text <string>\s+What to say\. \(required\)/);
    expect(help.stdout).toMatch(/--mood <calm\|happy>/);
  });

  it("exits non-zero on bad input, unknown tools and tool errors", async () => {
    const origin = await fixture(() => ({ "/mcp": mcp }));
    await cli("open", "e", `${origin}/mcp`);
    expect(await cli("e", "echo", "--times", "2")).toMatchObject({
      code: 2,
      stderr: "missing --text",
    });
    expect(
      await cli("e", "echo", "--text", "a", "--mood", "sad"),
    ).toMatchObject({
      code: 2,
      stderr: "--mood must be one of calm, happy",
    });
    expect((await cli("e", "nope")).code).toBe(2);
    expect(await cli("e", "fail")).toMatchObject({
      code: 1,
      stderr: "it broke",
    });
  });

  it("reads headers from --header-file or stdin into the secret store, never servers.json, and sends them", async () => {
    const origin = await fixture(() => ({ "/mcp": secureMcp }));
    const headerFile = join(home, "headers.txt");
    await writeFile(headerFile, "Authorization: Bearer s3cret\n");
    expect((await cli("open", "s", `${origin}/mcp`)).code).toBe(3);
    expect(
      (await cli("open", "s", `${origin}/mcp`, "--header-file", headerFile))
        .code,
    ).toBe(0);
    expect(saved.get("s")).toEqual({ Authorization: "Bearer s3cret" });
    const file = await readFile(join(home, "servers.json"), "utf8");
    expect(file).not.toContain("s3cret");
    expect(JSON.parse(file).servers.s.headers).toEqual(["Authorization"]);
    expect((await cli("s", "echo", "--text", "ok")).stdout).toBe("ok");
    expect(
      (
        await run(
          [`${origin}/mcp`, "--header-file", "-", "echo", "--text", "ok"],
          "Authorization: Bearer s3cret",
        )
      ).stdout,
    ).toBe("ok");
    expect(await cli("s", "--header-file", headerFile)).toMatchObject({
      code: 2,
    });
    saved.clear();
    expect(await cli("s", "echo", "--text", "ok")).toMatchObject({
      code: 1,
      stderr: `mcpnav: the keychain has no headers for "s"; open it again: mcpnav open s ${origin}/mcp --header-file <path|->`,
    });
    await run(
      ["open", "s", `${origin}/mcp`, "--header-file", "-"],
      "Authorization: Bearer s3cret",
    );
    expect(saved.get("s")).toEqual({ Authorization: "Bearer s3cret" });
    await cli("close", "s");
    expect(saved.has("s")).toBe(false);
  });

  it("keeps a tool from reading the stdin that --header-file - used", async () => {
    const origin = await fixture(() => ({ "/mcp": secureMcp }));
    const headers = "Authorization: Bearer s3cret";
    expect(
      await run([`${origin}/mcp`, "--header-file", "-", "login"], headers),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "stdin was already read by --header-file -; pass write-only values with --<flag>-file <path>, or the headers with --header-file <path>",
    });
    const tokenFile = join(home, "token.txt");
    await writeFile(tokenFile, "abc");
    expect(
      await run(
        [
          `${origin}/mcp`,
          "--header-file",
          "-",
          "login",
          "--token-file",
          tokenFile,
        ],
        headers,
      ),
    ).toEqual({ code: 0, stdout: "token of 3 characters", stderr: "" });
    // without --header-file -, the tool reads stdin as toolport's CLI does
    const headerFile = join(home, "headers.txt");
    await writeFile(headerFile, headers);
    expect(
      await run(
        [`${origin}/mcp`, "--header-file", headerFile, "login"],
        "abcd",
      ),
    ).toEqual({ code: 0, stdout: "token of 4 characters", stderr: "" });
  });

  it("names a bad header line without echoing it, and takes no header on argv", async () => {
    const origin = await fixture(() => ({ "/mcp": secureMcp }));
    expect(
      await run(
        ["open", "s", `${origin}/mcp`, "--header-file", "-"],
        "X-Ok: 1\nBearer s3cret-token",
      ),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr: 'mcpnav: --header-file - line 2 is not "Name: value"',
    });
    expect(
      await cli("open", "s", `${origin}/mcp`, "--header", "Bearer s3cret"),
    ).toEqual({
      code: 2,
      stdout: "",
      stderr: "mcpnav: unknown option --header",
    });
    expect(
      await cli("open", "s", `${origin}/mcp`, "--header-file", "-"),
    ).toMatchObject({
      code: 2,
      stderr: "mcpnav: --header-file -: stdin is a terminal",
    });
  });

  it("sends headers only to the origin the user typed", async () => {
    const other = await fixture(() => ({ "/mcp": secureMcp }));
    const typed = await fixture(() => ({
      "/.well-known/mcp.json": json({
        servers: [{ title: "Elsewhere", url: `${other}/mcp` }],
      }),
    }));
    const otherHost = new URL(other).host;
    const typedHost = new URL(typed).host;
    const refused = `mcpnav: ${typedHost} points to ${otherHost}; open that URL directly if you trust it: ${other}/mcp`;
    const stdin = "Authorization: Bearer s3cret";
    expect(
      await run(["open", "x", typed, "--header-file", "-"], stdin),
    ).toEqual({ code: 2, stdout: "", stderr: refused });
    expect(await nav.store.list()).toEqual({});
    expect(saved.size).toBe(0);
    expect(
      await run([typed, "--header-file", "-", "echo", "--text", "hi"], stdin),
    ).toMatchObject({ code: 2, stderr: refused });
    // without headers, a server on another origin is followed (this one then asks for sign-in)
    expect(await cli("open", "x", typed)).toMatchObject({ code: 3 });
    // and the user can open that URL directly with them
    expect(
      (await run(["open", "x", `${other}/mcp`, "--header-file", "-"], stdin))
        .code,
    ).toBe(0);
  });

  it("refuses bookmark names that are commands or not words", async () => {
    const origin = await fixture(() => ({ "/mcp": mcp }));
    expect(await cli("open", "ls", `${origin}/mcp`)).toMatchObject({
      code: 2,
      stderr: 'mcpnav: "ls" is a command; pick another name',
    });
    expect(await cli("open", "a b", `${origin}/mcp`)).toMatchObject({
      code: 2,
      stderr:
        'mcpnav: bookmark names are letters, digits, "-" and "_" (got "a b")',
    });
  });
});

describe("serve", () => {
  it("browses, inspects and calls through the meta-tools", async () => {
    const origin = await fixture(() => ({ "/mcp": mcp }));
    const toolkit = navToolkit(nav);
    expect(Object.keys(toolkit.tools)).toEqual([
      "open",
      "browse",
      "inspect",
      "call",
    ]);
    expect(
      await callTool(toolkit, "open", { url: `${origin}/mcp`, name: "e" }),
    ).toContain('opened "e"');
    expect(await callTool(toolkit, "browse", { target: "e" })).toContain(
      "echo       Says it back.",
    );
    const inspected = JSON.parse(
      (await callTool(toolkit, "inspect", {
        target: "e",
        tool: "echo",
      })) as string,
    );
    expect(inspected.inputSchema.required).toEqual(["text"]);
    expect(
      await callTool(toolkit, "call", {
        target: `${origin}/mcp`,
        tool: "echo",
        arguments: { text: "hi", times: 2 },
      }),
    ).toEqual({ said: "hi hi", times: 2 });
    await expect(
      callTool(toolkit, "call", { target: "e", tool: "echo", arguments: {} }),
    ).rejects.toThrow('echo: missing required argument "text"');
    await expect(
      callTool(toolkit, "call", { target: "e", tool: "fail" }),
    ).rejects.toThrow("it broke");
  });
});
