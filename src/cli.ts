import { CliError, runCli as runToolport, type CliIo } from "toolport/cli";
import { exitCodeOf, NavError } from "./errors";
import { formatPage } from "./format";
import {
  browse,
  close,
  endpointOf,
  logout,
  open,
  type Nav,
  type Page,
} from "./nav";
import { serve } from "./serve";
import { COMMANDS } from "./store";

export const USAGE = `mcpnav: open MCP servers by URL

  mcpnav <url|name>                        what the server is, and its tools
  mcpnav <url|name> <tool> --help          the tool's flags, from its input schema
  mcpnav <url|name> <tool> [--flag value ...] [--input JSON]
                                           call the tool
  mcpnav open [name] <url> [--header-file <path|->]
                                           bookmark a server; headers go to the keychain
  mcpnav ls                                bookmarks
  mcpnav close <name>                      remove a bookmark
  mcpnav logout <url|name>                 forget a server's sign-in
  mcpnav serve                             an MCP server (stdio): open, browse, inspect, call

  <url> is a URL or a bare domain: mcpnav finds the server through
  /.well-known/mcp.json, /.well-known/ai-catalog.json or a server card.
  A server that needs sign-in (MCP OAuth) gets it on first use: mcpnav
  prints a code to approve, or opens the sign-in page in the browser.
  --header-file reads "Name: value" lines from a file, or from stdin with -,
  and goes before the tool name; everything after it is the tool's.
  --json prints JSON for scripts and agents.`;

type Options = {
  json: boolean;
  help: boolean;
  headerFiles: string[];
  words: string[];
  /** Everything after the tool name, for the tool. */
  toolArgv: string[];
};

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;

/** "Name: value" lines; an error names the line, never its text. */
export const parseHeaderLines = (text: string, source: string) => {
  const headers: Record<string, string> = {};
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") return;
    const colon = line.indexOf(":");
    const name = colon > 0 ? line.slice(0, colon).trim() : "";
    if (!HEADER_NAME.test(name))
      throw new NavError(
        `${source} line ${index + 1} is not "Name: value"`,
        "usage",
      );
    headers[name] = line.slice(colon + 1).trim();
  });
  return headers;
};

/** mcpnav's own options and words, up to the tool name: the second word of `<target> <tool>`. */
const parseOptions = (argv: readonly string[]): Options => {
  const options: Options = {
    json: false,
    help: false,
    headerFiles: [],
    words: [],
    toolArgv: [],
  };
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === "--json") options.json = true;
    else if (token === "--help" || token === "-h") options.help = true;
    else if (token === "--header-file" || token.startsWith("--header-file=")) {
      const path =
        token === "--header-file"
          ? argv[++index]
          : token.slice("--header-file=".length);
      if (path === undefined || path === "")
        throw new NavError(
          "--header-file takes a path, or - for stdin",
          "usage",
        );
      options.headerFiles.push(path);
    } else if (token.startsWith("-"))
      throw new NavError(`unknown option ${token}`, "usage");
    else {
      options.words.push(token);
      if (options.words.length === 2 && !COMMANDS.includes(options.words[0]!)) {
        options.toolArgv = argv.slice(index + 1);
        break;
      }
    }
  }
  return options;
};

const shellQuote = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;

/** Tool names as toolport's CLI takes them: `step.done` is `step done`. */
const words = (name: string) => name.split(".").join(" ");

const hints = (label: string) =>
  [
    "",
    `mcpnav ${label} <tool> --help              its flags`,
    `mcpnav ${label} <tool> [--flag value ...]  call it`,
  ].join("\n");

const pageText = (page: Page) =>
  formatPage({
    ...page,
    snapshot: {
      ...page.snapshot,
      tools: page.snapshot.tools.map((tool) => ({
        ...tool,
        name: words(tool.name),
      })),
    },
  });

const pageJson = (page: Page) => ({
  ...(page.name !== undefined ? { name: page.name } : {}),
  url: page.url,
  title: page.snapshot.title,
  ...(page.snapshot.description !== undefined
    ? { description: page.snapshot.description }
    : {}),
  ...(page.snapshot.instructions !== undefined
    ? { instructions: page.snapshot.instructions }
    : {}),
  tools: page.snapshot.tools.map((tool) => ({
    name: tool.name,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool.description !== undefined
      ? { description: tool.description }
      : {}),
  })),
});

const readHeaders = async (io: CliIo, paths: readonly string[]) => {
  const headers: Record<string, string> = {};
  for (const path of paths) {
    let text: string;
    if (path === "-") {
      if (!io.readStdin)
        throw new NavError("--header-file -: stdin is a terminal", "usage");
      text = await io.readStdin();
    } else
      text = await (
        io.readFile ??
        (async (file: string) =>
          (await import("node:fs/promises")).readFile(file, "utf8"))
      )(path);
    Object.assign(headers, parseHeaderLines(text, `--header-file ${path}`));
  }
  return headers;
};

const run = async (quiet: Nav, io: CliIo): Promise<number> => {
  const nav: Nav = {
    ...quiet,
    signIn: {
      stderr: io.stderr,
      ...(io.openUrl ? { openUrl: io.openUrl } : {}),
    },
  };
  const {
    json,
    help,
    headerFiles,
    words: rest,
    toolArgv,
  } = parseOptions(io.argv);
  const headers = await readHeaders(io, headerFiles);
  const printJson = (value: unknown) =>
    io.stdout(JSON.stringify(value, null, io.pretty ? 2 : undefined));
  const noHeaders = (command: string) => {
    if (Object.keys(headers).length > 0)
      throw new NavError(`${command} takes no --header-file`, "usage");
  };
  const [first, ...more] = rest;
  if (
    first === undefined ||
    first === "help" ||
    (help && COMMANDS.includes(first))
  ) {
    io.stdout(USAGE);
    return first === undefined && !help ? 1 : 0;
  }
  if (first === "serve") {
    noHeaders("serve");
    if (more.length > 0 || json)
      throw new NavError("usage: mcpnav serve", "usage");
    // An MCP client has no terminal to show a sign-in in: servers are signed in to from the CLI.
    await serve(quiet);
    return 0;
  }
  if (first === "logout") {
    noHeaders("logout");
    if (more.length !== 1)
      throw new NavError("usage: mcpnav logout <url|name>", "usage");
    const forgot = await logout(nav, more[0]!);
    if (!json)
      io.stdout(
        forgot ? `signed out of ${more[0]}` : `no sign-in kept for ${more[0]}`,
      );
    return 0;
  }
  if (first === "ls") {
    noHeaders("ls");
    const servers = await nav.store.list();
    if (json)
      printJson(
        Object.fromEntries(
          Object.entries(servers).map(([name, bookmark]) => [
            name,
            { url: bookmark.url, title: bookmark.snapshot.title },
          ]),
        ),
      );
    else
      io.stdout(
        Object.keys(servers).length === 0
          ? "no bookmarks; open one: mcpnav open <name> <url>"
          : Object.entries(servers)
              .map(
                ([name, bookmark]) =>
                  `${name}  ${bookmark.snapshot.title}  ${bookmark.url}`,
              )
              .join("\n"),
      );
    return 0;
  }
  if (first === "open") {
    if (more.length === 0 || more.length > 2)
      throw new NavError(
        "usage: mcpnav open [name] <url> [--header-file <path|->]",
        "usage",
      );
    const [name, input] = more.length === 2 ? more : [undefined, more[0]!];
    const page = await open(nav, input!, {
      ...(name !== undefined ? { name } : {}),
      headers,
    });
    if (json) printJson(pageJson(page));
    else
      io.stdout(
        `opened "${page.name}"\n\n${pageText(page)}\n${hints(page.name)}`,
      );
    return 0;
  }
  if (first === "close") {
    noHeaders("close");
    if (more.length !== 1)
      throw new NavError("usage: mcpnav close <name>", "usage");
    await close(nav, more[0]!);
    if (!json) io.stdout(`closed "${more[0]}"`);
    return 0;
  }
  const target = first;
  const tool = more[0];
  if (tool === undefined) {
    const page = await browse(nav, target, { headers });
    if (json) printJson(pageJson(page));
    else io.stdout(`${pageText(page)}\n${hints(shellQuote(target))}`);
    return 0;
  }
  // The tool's own CLI is toolport's: flags from its input schema, --help, --json, exit codes.
  const endpoint = await endpointOf(nav, target, headers);
  return runToolport(
    {
      name: "mcpnav",
      servers: { [target]: endpoint },
    },
    {
      ...io,
      // The tool must not read stdin that --header-file - drained: a write-only value would arrive empty.
      ...(headerFiles.includes("-")
        ? {
            readStdin: () =>
              Promise.reject(
                new CliError(
                  "stdin was already read by --header-file -; pass write-only values with --<flag>-file <path>, or the headers with --header-file <path>",
                  "invalid_args",
                ),
              ),
          }
        : {}),
      argv: [
        target,
        tool,
        ...(json ? ["--json"] : []),
        ...(help ? ["--help"] : []),
        ...toolArgv,
      ],
    },
  );
};

/** Runs `io.argv`; resolves to the exit code. */
export const runCli = async (nav: Nav, io: CliIo): Promise<number> => {
  try {
    return await run(nav, io);
  } catch (error) {
    if (error instanceof NavError) {
      io.stderr(`mcpnav: ${error.message}`);
      return exitCodeOf(error.code);
    }
    io.stderr(
      `mcpnav: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
};
