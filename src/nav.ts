import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import { validateArgs, type JsonSchema } from "toolport";
import { connect, type Connection } from "./connect";
import { NavError } from "./errors";
import type { Secrets } from "./keychain";
import { authorizedFetch, type OAuthStore, type SignIn } from "./oauth";
import { parseTarget, resolve, type Card } from "./resolve";
import {
  checkName,
  isFresh,
  type Bookmark,
  type BookmarkStore,
  type Snapshot,
} from "./store";

export type Nav = {
  readonly store: BookmarkStore;
  readonly secrets: Secrets;
  readonly oauth: OAuthStore;
  /** Where a sign-in shows its link or code; without it, a server that needs one fails. */
  readonly signIn?: SignIn;
};

const hasAuthorization = (headers: Record<string, string>) =>
  Object.keys(headers).some((name) => name.toLowerCase() === "authorization");

/** OAuth for each endpoint, unless the headers bring their own Authorization. */
const authOf = (nav: Nav, headers: Record<string, string>) => (url: string) =>
  hasAuthorization(headers) ? undefined : nav.oauth.provider(url, nav.signIn);

/** The endpoint as toolport's CLI takes it: OAuth through its fetch, unless the headers bring their own Authorization. */
const endpointWith = (
  nav: Nav,
  url: string,
  headers: Record<string, string>,
) => {
  const auth = authOf(nav, headers)(url);
  return { url, headers, ...(auth ? { fetch: authorizedFetch(auth) } : {}) };
};

/** A browse page: the server and its tools. */
export type Page = {
  readonly name?: string;
  readonly url: string;
  readonly snapshot: Snapshot;
};

/** A domain or URL; anything else is a bookmark name. */
export const isUrlTarget = (target: string) =>
  target.includes("://") ||
  target.includes(".") ||
  /^localhost(:|$)/.test(target);

const snapshotOf = (
  card: Card,
  connection: Connection,
  tools: Tool[],
): Snapshot => {
  const { serverInfo, instructions } = connection;
  const description = card.description ?? serverInfo.description;
  return {
    at: Date.now(),
    title:
      card.title ??
      serverInfo.title ??
      card.name ??
      serverInfo.name ??
      connection.url,
    ...(description !== undefined ? { description } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    tools,
  };
};

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");

const listTools = async (connection: Connection, card: Card) =>
  snapshotOf(card, connection, await connection.tools());

/** Finds the server, saves it under `name` (or one taken from its title), with `headers` in the keychain. */
export const open = async (
  nav: Nav,
  input: string,
  options: { name?: string; headers?: Record<string, string> } = {},
): Promise<Page & { name: string }> => {
  if (options.name !== undefined) checkName(options.name);
  const headers = options.headers ?? {};
  const { connection, via, card } = await resolve(
    input,
    headers,
    authOf(nav, headers),
  );
  let snapshot: Snapshot;
  try {
    snapshot = await listTools(connection, card);
  } finally {
    await connection.close();
  }
  const name = options.name ?? slug(snapshot.title);
  const existing = await nav.store.get(name);
  if (options.name === undefined) {
    if (name === "")
      throw new NavError(
        `${connection.url} gives no name to save it under; pass one: mcpnav open <name> ${input}`,
        "usage",
      );
    checkName(name);
    if (existing && existing.url !== connection.url)
      throw new NavError(
        `"${name}" already opens ${existing.url}; pass another name: mcpnav open <name> ${input}`,
        "usage",
      );
  }
  if (Object.keys(headers).length > 0) await nav.secrets.set(name, headers);
  else if (existing && existing.headers.length > 0)
    await nav.secrets.delete(name);
  const bookmark: Bookmark = {
    url: connection.url,
    input,
    via,
    headers: Object.keys(headers),
    snapshot,
  };
  await nav.store.put(name, bookmark);
  return { name, url: bookmark.url, snapshot };
};

export const close = async (nav: Nav, name: string) => {
  const bookmark = await bookmarkOf(nav, name, {});
  if (bookmark.headers.length > 0) await nav.secrets.delete(name);
  await nav.store.remove(name);
};

/** A bookmark by name; its headers were set at `open`, so none are taken here. */
const bookmarkOf = async (
  nav: Nav,
  name: string,
  headers: Record<string, string>,
) => {
  if (Object.keys(headers).length > 0)
    throw new NavError(
      `a bookmark's headers are set when it is opened: mcpnav open ${name} <url> --header-file <path|->`,
      "usage",
    );
  const bookmark = await nav.store.get(name);
  if (bookmark) return bookmark;
  const names = Object.keys(await nav.store.list());
  throw new NavError(
    `no bookmark "${name}"; ${
      names.length > 0 ? `open ones: ${names.join(", ")}` : "none are open"
    }. Open it with: mcpnav open ${name} <url>`,
    "usage",
  );
};

const savedHeaders = async (nav: Nav, name: string, bookmark: Bookmark) => {
  if (bookmark.headers.length === 0) return {};
  const headers = await nav.secrets.get(name);
  if (headers) return headers;
  throw new NavError(
    `the keychain has no headers for "${name}"; open it again: mcpnav open ${name} ${bookmark.input} --header-file <path|->`,
    "error",
  );
};

/**
 * Opens `target` (a bookmark or a URL) for `withPage`. A bookmark's fresh snapshot
 * is used as is, and a stale one is refreshed and saved; a URL is resolved
 * every time.
 */
const visit = async <Value>(
  nav: Nav,
  target: string,
  options: { headers?: Record<string, string>; connect: boolean },
  withPage: (page: Page, connection: Connection | undefined) => Promise<Value>,
): Promise<Value> => {
  const headers = options.headers ?? {};
  if (!isUrlTarget(target)) {
    const bookmark = await bookmarkOf(nav, target, headers);
    const fresh = isFresh(bookmark.snapshot);
    const saved = await savedHeaders(nav, target, bookmark);
    const connection =
      options.connect || !fresh
        ? await connect(bookmark.url, saved, authOf(nav, saved)(bookmark.url))
        : undefined;
    try {
      let snapshot = bookmark.snapshot;
      if (!fresh && connection) {
        snapshot = await listTools(connection, {
          title: bookmark.snapshot.title,
          ...(bookmark.snapshot.description !== undefined
            ? { description: bookmark.snapshot.description }
            : {}),
        });
        await nav.store.put(target, { ...bookmark, snapshot });
      }
      return await withPage(
        { name: target, url: bookmark.url, snapshot },
        connection,
      );
    } finally {
      await connection?.close();
    }
  }
  const { connection, card } = await resolve(
    target,
    headers,
    authOf(nav, headers),
  );
  try {
    const snapshot = await listTools(connection, card);
    return await withPage({ url: connection.url, snapshot }, connection);
  } finally {
    await connection.close();
  }
};

const toolOf = (page: Page, name: string): Tool => {
  const tool = page.snapshot.tools.find((one) => one.name === name);
  if (tool) return tool;
  throw new NavError(
    `${page.name ?? page.url} has no tool "${name}"; its tools: ${
      page.snapshot.tools.map((one) => one.name).join(", ") || "none"
    }`,
    "usage",
  );
};

export const browse = (
  nav: Nav,
  target: string,
  options: { headers?: Record<string, string> } = {},
) => visit(nav, target, { ...options, connect: false }, async (page) => page);

export const inspect = (
  nav: Nav,
  target: string,
  tool: string,
  options: { headers?: Record<string, string> } = {},
) =>
  visit(nav, target, { ...options, connect: false }, async (page) =>
    toolOf(page, tool),
  );

/** Calls `tool`, after checking `args` against its input schema. */
export const call = (
  nav: Nav,
  target: string,
  tool: string,
  args: Record<string, unknown>,
  options: { headers?: Record<string, string> } = {},
): Promise<CallToolResult> =>
  visit(
    nav,
    target,
    { ...options, connect: true },
    async (page, connection) => {
      const schema = toolOf(page, tool).inputSchema as JsonSchema;
      const errors = validateArgs(schema, args, { strict: true });
      if (errors.length > 0)
        throw new NavError(`${tool}: ${errors.join("; ")}`, "usage");
      return connection!.call(tool, args);
    },
  );

/** The endpoint and headers to call `target` with: a bookmark's saved ones, or a URL resolved now. */
export const endpointOf = async (
  nav: Nav,
  target: string,
  headers: Record<string, string> = {},
): Promise<{
  url: string;
  headers: Record<string, string>;
  fetch?: typeof fetch;
}> => {
  if (isUrlTarget(target)) {
    const { connection } = await resolve(target, headers, authOf(nav, headers));
    await connection.close();
    return endpointWith(nav, connection.url, headers);
  }
  const bookmark = await bookmarkOf(nav, target, headers);
  return endpointWith(
    nav,
    bookmark.url,
    await savedHeaders(nav, target, bookmark),
  );
};

/** Forgets the OAuth tokens of a bookmark, or of an endpoint by its URL; false when there were none. */
export const logout = async (nav: Nav, target: string) =>
  nav.oauth.forget(
    isUrlTarget(target)
      ? parseTarget(target).href
      : (await bookmarkOf(nav, target, {})).url,
  );
