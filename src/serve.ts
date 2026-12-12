import { defineToolkit, tool, toolResult, type McpToolResult } from "toolport";
import { serveMcpStdio } from "toolport/mcp";
import { formatPage } from "./format";
import { browse, call, inspect, open, type Nav } from "./nav";

const TARGET = {
  type: "string",
  description: "A bookmark name, a URL or a domain.",
} as const;

/** open, browse, inspect and call as MCP tools, so one MCP server reaches any MCP URL. */
export const navToolkit = (nav: Nav) =>
  defineToolkit({
    name: "mcpnav",
    description:
      "Use any MCP server by URL: browse it, inspect one tool, then call it.",
    tools: {
      open: tool({
        description: "Bookmark the MCP server at a URL or domain under a name.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "A URL or a domain." },
            name: {
              type: "string",
              description: "Bookmark name; defaults to the server's title.",
            },
          },
          required: ["url"],
        },
        execute: async ({ url, name }) => {
          const page = await open(nav, url, name !== undefined ? { name } : {});
          return `opened "${page.name}"\n\n${formatPage(page)}`;
        },
      }),
      browse: tool({
        description: "What a server is, and its tools.",
        parameters: {
          type: "object",
          properties: { target: TARGET },
          required: ["target"],
        },
        execute: async ({ target }) => formatPage(await browse(nav, target)),
      }),
      inspect: tool({
        description: "One tool's description and input schema.",
        parameters: {
          type: "object",
          properties: { target: TARGET, tool: { type: "string" } },
          required: ["target", "tool"],
        },
        execute: async ({ target, tool: name }) => {
          const { title, description, inputSchema } = await inspect(
            nav,
            target,
            name,
          );
          return JSON.stringify({ name, title, description, inputSchema });
        },
      }),
      call: tool({
        description: "Call a tool on a server.",
        parameters: {
          type: "object",
          properties: {
            target: TARGET,
            tool: { type: "string" },
            arguments: { type: "object", description: "The tool's inputs." },
          },
          required: ["target", "tool"],
        },
        execute: async ({ target, tool: name, arguments: args }) =>
          toolResult(
            (await call(
              nav,
              target,
              name,
              (args ?? {}) as Record<string, unknown>,
            )) as McpToolResult,
          ),
      }),
    },
  });

export const serve = (nav: Nav) => serveMcpStdio(navToolkit(nav));
