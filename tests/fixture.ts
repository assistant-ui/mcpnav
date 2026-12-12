import { createServer, type Server } from "node:http";
import { defineToolkit, tool, toolResult } from "toolport";
import { bearerToken } from "toolport/auth";
import { createMcpFetchHandler } from "toolport/mcp";

export const echo = defineToolkit({
  name: "echo-fixture",
  tools: {
    echo: tool({
      title: "Echo",
      description: "Says it back. Repeats on request.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "What to say." },
          times: { type: "integer", description: "How many times." },
          loud: { type: "boolean" },
          mood: { type: "string", enum: ["calm", "happy"] },
        },
        required: ["text"],
      },
      execute: ({ text, times, loud }) => {
        const said = Array.from({ length: times ?? 1 }, () =>
          loud ? text.toUpperCase() : text,
        ).join(" ");
        return toolResult({
          content: [{ type: "text", text: said }],
          structuredContent: { said, times: times ?? 1 },
        });
      },
    }),
    "notes.add": tool({
      description: "Adds a note.",
      parameters: {
        type: "object",
        properties: { body: { type: "string" } },
        required: ["body"],
      },
      execute: ({ body }) => `added: ${body}`,
    }),
    login: tool({
      description: "Takes a secret.",
      parameters: {
        type: "object",
        properties: { token: { type: "string", writeOnly: true } },
        required: ["token"],
      },
      execute: ({ token }) => `token of ${token.length} characters`,
    }),
    fail: tool({
      description: "Always fails.",
      execute: () => {
        throw new Error("it broke");
      },
    }),
  },
});

type Route = (request: Request) => Promise<Response> | Response;

/** A loopback server for `routes`, keyed by path; anything else is 404. */
export const serveFixture = async (
  routes: (origin: string) => Record<string, Route>,
): Promise<{ origin: string; close: () => Promise<void> }> => {
  let table: Record<string, Route> = {};
  const server: Server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
    const request = new Request(url.href.replace("http://127.0.0.1", origin), {
      method: incoming.method ?? "GET",
      headers: incoming.headers as Record<string, string>,
      ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
    });
    const route = table[url.pathname];
    const response = route
      ? await route(request)
      : new Response("not found", { status: 404 });
    outgoing.writeHead(
      response.status,
      Object.fromEntries(response.headers.entries()),
    );
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("not listening");
  const origin = `http://127.0.0.1:${address.port}`;
  table = routes(origin);
  return {
    origin,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
};

export const mcp = createMcpFetchHandler(echo);
export const secureMcp = createMcpFetchHandler(echo, {
  auth: bearerToken("s3cret", { sub: "test", scopes: [] }),
});

export const json = (value: unknown) => () => Response.json(value);
