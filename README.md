# mcpnav

Open MCP servers by URL, like web pages: browse a server, read one tool's flags, call it. Every server is a CLI, built by [toolport](https://www.npmjs.com/package/toolport)'s CLI from its tools.

```sh
mcpnav https://simonfarshid.com                 # what the server is, and its tools
mcpnav https://simonfarshid.com random_fact     # call a tool, no setup
mcpnav open sf https://simonfarshid.com         # bookmark it as "sf"
mcpnav sf                                       # browse, from the bookmark's snapshot
mcpnav sf random_fact --help                    # flags from the tool's input schema
mcpnav sf random_fact
mcpnav ls
mcpnav close sf
```

## Install

Node.js 20.19 or later:

```sh
npm i -g mcpnav
```

Or without installing:

```sh
npx -y mcpnav https://simonfarshid.com random_fact
```

## Finding the server

A URL or a bare domain (read as https). mcpnav tries, in order:

1. the URL itself as a Streamable HTTP endpoint (when it has a path), with its card at `<endpoint>/server-card`
2. `<origin>/.well-known/mcp.json`: its `servers` with `streamable-http` transport
3. `<origin>/.well-known/ai-catalog.json`: entries of type `application/mcp-server-card+json`, linked or inline
4. the URL itself as a server card (when it has a path): its first `streamable-http` remote without URL variables
5. `<origin>/mcp`, then `<origin>/`

A document that lists several servers fails with each one's URL; open one by its URL. Nothing found fails with every place tried.

## Calling tools

Everything after the tool name goes to toolport's CLI as typed: flags from the input schema (`--text hi`, `--loud`, `--no-loud`), `--input <JSON object|@file>`, `--json`, `--fields`, `--help`.

- Text content prints by default; `--json` prints `structuredContent`, else the text.
- Exit codes: 2 bad input or an unknown tool, 3 unauthorized, 1 a tool error or anything else.
- Dotted tool names are command groups: `notes.add` is `mcpnav <server> notes add`.

## Bookmarks and headers

- `~/.mcpnav/servers.json` (or `$MCPNAV_HOME/servers.json`) keeps each bookmark's URL and a snapshot of its tools; `mcpnav <name>` reads the snapshot for 10 minutes, then refreshes it.
- `mcpnav open <name> <url> --header-file <path|->` reads `Name: value` lines from a file, or from stdin with `-`, so tokens never sit on the command line. It stores them in the macOS keychain (service `mcpnav`, account `<name>`); servers.json keeps only their names. `--header-file` before the tool name also works on an inline URL, unsaved.

  ```sh
  printf 'Authorization: Bearer %s\n' "$TOKEN" | mcpnav open gh https://example.com/mcp --header-file -
  ```

- Headers go only to the origin you typed. When discovery points to another origin, `open` and inline calls with headers refuse and name that URL; open it directly if you trust it. Without headers, discovery follows it.
- A server that answers 401 or 403 and offers no sign-in fails with exit 3.

## Sign-in

A server that answers 401 with MCP OAuth (its `WWW-Authenticate` names its resource metadata) gets a sign-in on first use, for `mcpnav <url>` and `mcpnav open <name> <url>` alike:

- mcpnav finds the authorization server and registers itself there (dynamic client registration), once per authorization server.
- Where the server grants mcpnav the device grant, it prints a link and a code to approve from any device. Otherwise it opens the sign-in page in the browser (on a terminal; elsewhere it prints the link) and takes the answer on a localhost redirect.
- Tokens stay in `~/.mcpnav/oauth.json` (owner-only), by server, never printed; mcpnav refreshes them before they expire, keeping each rotated refresh token.
- `mcpnav logout <url|name>` forgets a server's tokens. `mcpnav serve` signs in to no new server: sign in from the CLI first.
- Headers with their own `Authorization` take the place of sign-in.

## MCP server

`mcpnav serve` is an MCP server on stdio with four tools: `open`, `browse`, `inspect` and `call` (arguments as a JSON object). Bookmarks are shared with the CLI.

```sh
claude mcp add -s user mcpnav -- mcpnav serve
# or, without installing:
claude mcp add -s user mcpnav -- npx -y mcpnav serve
```

## Development

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## License

MIT
