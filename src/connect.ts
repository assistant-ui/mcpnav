import {
  Client,
  type AuthProvider,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/client";
import { NavError, withToken } from "./errors";

/** A live connection to one MCP server over Streamable HTTP. */
export type Connection = {
  readonly url: string;
  readonly serverInfo: {
    readonly name: string;
    readonly title?: string;
    readonly description?: string;
  };
  readonly instructions?: string;
  tools(): Promise<Tool[]>;
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
};

const isAuthFailure = (error: unknown) =>
  error instanceof UnauthorizedError ||
  (error instanceof SdkHttpError &&
    (error.status === 401 || error.status === 403));

/** A server that answered 401 or 403: it exists and wants credentials. */
export const authError = (url: string, error: unknown) =>
  new NavError(
    `${url} needs sign-in (${error instanceof SdkHttpError ? error.status : 401}); ` +
      `open it with a token: ${withToken(url)}`,
    "unauthorized",
  );

export const describeError = (error: unknown) =>
  error instanceof SdkHttpError
    ? `HTTP ${error.status}`
    : error instanceof Error
      ? error.message
      : String(error);

/** Connects with the official MCP client, signing in through `auth`; a 401 or 403 left throws an `unauthorized` NavError. */
export const connect = async (
  url: string,
  headers: Record<string, string> = {},
  auth?: AuthProvider,
): Promise<Connection> => {
  const client = new Client(
    { name: "mcpnav", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
    ...(auth ? { authProvider: auth } : {}),
  });
  const fail = (error: unknown): never => {
    if (isAuthFailure(error)) throw authError(url, error);
    throw error;
  };
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => {});
    fail(error);
  }
  const info = client.getServerVersion();
  const instructions = client.getInstructions();
  return {
    url,
    serverInfo: {
      name: info?.name ?? "",
      ...(info?.title !== undefined ? { title: info.title } : {}),
      ...(info?.description !== undefined
        ? { description: info.description }
        : {}),
    },
    ...(instructions !== undefined ? { instructions } : {}),
    tools: async () => {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      try {
        do {
          const page = await client.listTools(
            cursor === undefined ? undefined : { cursor },
          );
          tools.push(...page.tools);
          cursor = page.nextCursor || undefined;
        } while (cursor !== undefined);
      } catch (error) {
        fail(error);
      }
      return tools;
    },
    call: async (name, args) => {
      try {
        return (await client.callTool({
          name,
          arguments: args,
        })) as CallToolResult;
      } catch (error) {
        return fail(error);
      }
    },
    close: () => client.close(),
  };
};
