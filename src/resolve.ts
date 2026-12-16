import type { AuthProvider } from "@modelcontextprotocol/client";
import { connect, describeError, type Connection } from "./connect";
import { NavError } from "./errors";

/** What a discovery document says about a server before connecting. */
export type Card = {
  readonly name?: string;
  readonly title?: string;
  readonly description?: string;
};

export type Resolved = {
  readonly connection: Connection;
  readonly via:
    "endpoint" | "mcp.json" | "ai-catalog.json" | "server-card" | "direct";
  readonly card: Card;
};

const SERVER_CARD_TYPE = "application/mcp-server-card+json";
const FETCH_TIMEOUT_MS = 10_000;

/** A URL, or a bare domain read as https. */
export const parseTarget = (input: string): URL => {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input)
    ? input
    : `https://${input}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new NavError(`not a URL or domain: ${input}`, "usage");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new NavError(`only http and https URLs work: ${input}`, "usage");
  return url;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown) =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const cardOf = (value: Record<string, unknown>): Card => {
  const name = text(value.name);
  const title = text(value.title);
  const description = text(value.description);
  return {
    ...(name !== undefined ? { name } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  };
};

/** JSON from `url`, or a reason it isn't there (404, an HTML page, a timeout). */
const fetchJson = async (
  url: string,
  accept: string,
): Promise<{ json: unknown } | { missing: string }> => {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    return { missing: describeError(error) };
  }
  if (!response.ok) return { missing: `HTTP ${response.status}` };
  try {
    return { json: JSON.parse(await response.text()) };
  } catch {
    return { missing: "not JSON" };
  }
};

type Candidate = { readonly url: string; readonly card: Card };

/** The Streamable HTTP endpoint a server card names; remotes with URL variables need input mcpnav v1 can't give. */
const remoteOf = (card: Record<string, unknown>): string | undefined => {
  const remotes = Array.isArray(card.remotes) ? card.remotes : [];
  for (const remote of remotes) {
    if (!isRecord(remote) || remote.type !== "streamable-http") continue;
    const url = text(remote.url);
    if (url !== undefined && !url.includes("{")) return url;
  }
  return undefined;
};

const fromMcpJson = (json: unknown): Candidate[] | undefined => {
  if (!isRecord(json) || !Array.isArray(json.servers)) return undefined;
  return json.servers.flatMap((server) => {
    if (!isRecord(server)) return [];
    const url = text(server.url);
    if (url === undefined) return [];
    if (
      server.transport !== undefined &&
      server.transport !== "streamable-http"
    )
      return [];
    return [{ url, card: cardOf(server) }];
  });
};

const fromServerCard = (json: unknown): Candidate | undefined => {
  if (!isRecord(json)) return undefined;
  const url = remoteOf(json);
  return url === undefined ? undefined : { url, card: cardOf(json) };
};

const fromAiCatalog = async (
  json: unknown,
): Promise<Candidate[] | undefined> => {
  if (!isRecord(json) || !Array.isArray(json.entries)) return undefined;
  const candidates: Candidate[] = [];
  for (const entry of json.entries) {
    if (!isRecord(entry) || entry.type !== SERVER_CARD_TYPE) continue;
    if (isRecord(entry.data)) {
      const candidate = fromServerCard(entry.data);
      if (candidate) candidates.push(candidate);
      continue;
    }
    const url = text(entry.url);
    if (url === undefined) continue;
    const card = await fetchJson(url, SERVER_CARD_TYPE);
    if ("missing" in card)
      throw new NavError(
        `the AI catalog's server card ${url} is unreadable (${card.missing})`,
        "error",
      );
    const candidate = fromServerCard(card.json);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
};

/** The card at SEP-2127's reserved `<endpoint>/server-card`, when the server has one there. */
const cardAt = async (endpoint: string): Promise<Card> => {
  const url = new URL(endpoint);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/server-card`;
  url.search = "";
  const card = await fetchJson(url.href, SERVER_CARD_TYPE);
  return "json" in card && isRecord(card.json) ? cardOf(card.json) : {};
};

/** One listed server is opened; several are named, to be opened by URL. */
const pick = (source: string, candidates: Candidate[]): Candidate => {
  if (candidates.length === 1) return candidates[0]!;
  throw new NavError(
    `${source} lists ${candidates.length} MCP servers; open one by its URL:\n` +
      candidates
        .map(({ url, card }) => `  ${card.title ?? card.name ?? url}  ${url}`)
        .join("\n"),
    "usage",
  );
};

/**
 * Finds the MCP server behind a URL or domain and connects to it, sending
 * `headers` only to the typed URL's origin. Tries, in
 * order: the URL itself as an endpoint (when it has a path),
 * /.well-known/mcp.json, /.well-known/ai-catalog.json, the URL as a server
 * card (when it has a path), then <origin>/mcp and the origin itself.
 * `auth` signs in to the endpoint it is given, when it gives one.
 */
export const resolve = async (
  input: string,
  headers: Record<string, string> = {},
  auth: (url: string) => AuthProvider | undefined = () => undefined,
): Promise<Resolved> => {
  const target = parseTarget(input);
  const { origin } = target;
  const hasPath = target.pathname !== "/" || target.search !== "";
  const tried: string[] = [];
  const attempt = async (url: string) => {
    try {
      return await connect(url, headers, auth(url));
    } catch (error) {
      if (error instanceof NavError) throw error;
      tried.push(`${url} (${describeError(error)})`);
      return undefined;
    }
  };
  /** A server a discovery document lists must answer: a failure there is the answer. */
  const listed = async (
    via: Resolved["via"],
    { url, card }: Candidate,
  ): Promise<Resolved> => {
    let listedUrl: URL;
    try {
      listedUrl = new URL(url);
    } catch {
      throw new NavError(`${via} names ${url}, which is not a URL`, "error");
    }
    // Headers go only to the origin the user typed.
    if (Object.keys(headers).length > 0 && listedUrl.origin !== origin)
      throw new NavError(
        `${target.host} points to ${listedUrl.host}; open that URL directly if you trust it: ${url}`,
        "usage",
      );
    try {
      return { connection: await connect(url, headers, auth(url)), via, card };
    } catch (error) {
      if (error instanceof NavError) throw error;
      throw new NavError(
        `${via} names ${url}, which failed: ${describeError(error)}`,
        "error",
      );
    }
  };

  if (hasPath) {
    const connection = await attempt(target.href);
    if (connection)
      return { connection, via: "endpoint", card: await cardAt(target.href) };
  }

  const mcpJsonUrl = `${origin}/.well-known/mcp.json`;
  const mcpJson = await fetchJson(mcpJsonUrl, "application/json");
  const fromMcp = "json" in mcpJson ? fromMcpJson(mcpJson.json) : undefined;
  if (fromMcp !== undefined && fromMcp.length > 0)
    return listed("mcp.json", pick(mcpJsonUrl, fromMcp));
  tried.push(
    `${mcpJsonUrl} (${"missing" in mcpJson ? mcpJson.missing : "no streamable-http server listed"})`,
  );

  const catalogUrl = `${origin}/.well-known/ai-catalog.json`;
  const catalog = await fetchJson(
    catalogUrl,
    "application/ai-catalog+json, application/json",
  );
  const fromCatalog =
    "json" in catalog ? await fromAiCatalog(catalog.json) : undefined;
  if (fromCatalog !== undefined && fromCatalog.length > 0)
    return listed("ai-catalog.json", pick(catalogUrl, fromCatalog));
  tried.push(
    `${catalogUrl} (${"missing" in catalog ? catalog.missing : "no MCP server card listed"})`,
  );

  if (hasPath) {
    const card = await fetchJson(target.href, SERVER_CARD_TYPE);
    const candidate = "json" in card ? fromServerCard(card.json) : undefined;
    if (candidate) return listed("server-card", candidate);
  }

  for (const url of [`${origin}/mcp`, `${origin}/`]) {
    if (hasPath && url === target.href) continue;
    const connection = await attempt(url);
    if (connection)
      return { connection, via: "direct", card: await cardAt(url) };
  }
  throw new NavError(
    `no MCP server found at ${input}; tried:\n${tried.map((line) => `  ${line}`).join("\n")}`,
    "not_found",
  );
};
