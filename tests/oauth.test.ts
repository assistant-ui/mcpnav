import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool } from "toolport";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runCli } from "../src/cli";
import type { Nav } from "../src/nav";
import { oauthStore } from "../src/oauth";
import { navToolkit } from "../src/serve";
import { bookmarkStore } from "../src/store";
import { mcp, serveFixture } from "./fixture";

const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";

/** An MCP server behind its own OAuth authorization server: DCR, PKCE, refresh rotation and, with `device`, the device grant. */
const authorizedServer = async (options: {
  device?: boolean;
  expiresIn?: number;
}) => {
  const issued = { access: new Set<string>(), refresh: new Set<string>() };
  const codes = new Map<string, { challenge: string; resource: string }>();
  const log: string[] = [];
  let polls = 0;
  const tokens = () => {
    const access = `at-${randomUUID()}`;
    const refresh = `rt-${randomUUID()}`;
    issued.access.add(access);
    issued.refresh.add(refresh);
    return Response.json({
      access_token: access,
      token_type: "Bearer",
      expires_in: options.expiresIn ?? 3600,
      refresh_token: refresh,
    });
  };
  const error = (code: string) =>
    Response.json({ error: code }, { status: 400 });
  const server = await serveFixture((origin) => ({
    "/.well-known/oauth-protected-resource/mcp": () =>
      Response.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
      }),
    "/.well-known/oauth-authorization-server": () =>
      Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        grant_types_supported: ["authorization_code", "refresh_token", DEVICE],
        device_authorization_endpoint: `${origin}/device`,
      }),
    "/register": async (request) => {
      const meta = (await request.json()) as Record<string, unknown>;
      log.push("register");
      return Response.json(
        {
          ...meta,
          client_id: `client-${randomUUID()}`,
          grant_types: (meta.grant_types as string[]).filter(
            (grant) => options.device || grant !== DEVICE,
          ),
        },
        { status: 201 },
      );
    },
    "/authorize": (request) => {
      const query = new URL(request.url).searchParams;
      const code = `code-${randomUUID()}`;
      codes.set(code, {
        challenge: query.get("code_challenge")!,
        resource: query.get("resource")!,
      });
      const back = new URL(query.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", query.get("state")!);
      return new Response(null, {
        status: 302,
        headers: { location: back.href },
      });
    },
    "/device": async (request) => {
      const form = new URLSearchParams(await request.text());
      log.push(`device ${form.get("resource")}`);
      return Response.json({
        device_code: "dc-1",
        user_code: "WXYZ-1234",
        verification_uri: `${origin}/activate`,
        expires_in: 60,
        interval: 0,
      });
    },
    "/token": async (request) => {
      const form = new URLSearchParams(await request.text());
      const grant = form.get("grant_type");
      log.push(grant!);
      if (grant === "authorization_code") {
        const code = codes.get(form.get("code")!);
        codes.delete(form.get("code")!);
        const verified = createHash("sha256")
          .update(form.get("code_verifier")!)
          .digest("base64url");
        if (!code || code.challenge !== verified) return error("invalid_grant");
        expect(form.get("resource")).toBe(code.resource);
        return tokens();
      }
      if (grant === "refresh_token") {
        // Rotation: a refresh token works once.
        if (!issued.refresh.delete(form.get("refresh_token")!))
          return error("invalid_grant");
        return tokens();
      }
      if (grant === DEVICE)
        return ++polls < 2 ? error("authorization_pending") : tokens();
      return error("unsupported_grant_type");
    },
    "/mcp": (request) => {
      const token = request.headers.get("authorization")?.slice(7);
      if (token !== undefined && issued.access.has(token)) return mcp(request);
      return Response.json(
        { error: "signed-out" },
        {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${new URL(request.url).origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        },
      );
    },
  }));
  stops.push(server.close);
  return { url: `${server.origin}/mcp`, issued, log };
};

let home: string;
let nav: Nav;
const stops: (() => Promise<void>)[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "mcpnav-oauth-"));
  nav = {
    store: bookmarkStore(home),
    secrets: {
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
    },
    oauth: oauthStore(home),
  };
});

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await rm(home, { recursive: true, force: true });
});

/** A person who allows the sign-in: follows the authorization server's redirect back to mcpnav. */
const allow = async (url: string) => {
  const page = await fetch(url, { redirect: "manual" });
  await fetch(page.headers.get("location")!);
};

/** The CLI on a terminal, whose browser `allow`s; off one (`browser` false), the person opens the printed link. */
const cli = async (argv: string[], browser = true) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const opened: string[] = [];
  const code = await runCli(nav, {
    argv,
    stdout: (line) => stdout.push(line),
    stderr: (line) => {
      stderr.push(line);
      const link = /: open (http\S+)$/.exec(line)?.[1];
      if (!browser && link) void allow(link);
    },
    ...(browser
      ? {
          openUrl: async (url: string) => {
            opened.push(url);
            await allow(url);
          },
        }
      : {}),
  });
  return {
    code,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    opened,
  };
};

const saved = async () => JSON.parse(await readFile(nav.oauth.path, "utf8"));

it("signs in with the browser on a 401, keeps the tokens owner-only and never prints them", async () => {
  const server = await authorizedServer({});
  const first = await cli([server.url]);
  expect(first.code).toBe(0);
  expect(first.stdout).toContain("echo");
  expect(first.opened).toHaveLength(1);
  expect(first.opened[0]).toContain("code_challenge_method=S256");
  expect(first.stderr).toMatch(/^Sign in to 127\.0\.0\.1:\d+: opening http/);
  expect(first.stderr).toContain("Signed in to 127.0.0.1:");
  expect((await stat(nav.oauth.path)).mode & 0o777).toBe(0o600);
  const { grants } = await saved();
  const token: string = grants[server.url].tokens.access_token;
  expect(server.issued.access.has(token)).toBe(true);
  expect(`${first.stdout}${first.stderr}`).not.toContain(token);

  // The stored token is used: no second sign-in or registration, and a tool call carries it.
  const second = await cli([server.url, "echo", "--text", "hi"]);
  expect(second).toMatchObject({ code: 0, stdout: "hi", opened: [] });
  expect(server.log.filter((entry) => entry === "register")).toHaveLength(1);
});

it("signs in with the device grant when the server grants it, printing the code", async () => {
  const server = await authorizedServer({ device: true });
  const { code, stderr, opened } = await cli(["open", "dev", server.url]);
  expect(code).toBe(0);
  expect(opened).toEqual([]);
  expect(stderr).toContain("/activate and enter the code WXYZ-1234");
  expect(server.log).toContain(`device ${server.url}`);
  expect(await cli(["dev", "echo", "--text", "yo"])).toMatchObject({
    code: 0,
    stdout: "yo",
  });
});

it("refreshes an expiring token with rotation, and signs in again when the refresh token is refused", async () => {
  const server = await authorizedServer({ expiresIn: 30 });
  expect((await cli(["open", "s", server.url])).code).toBe(0);
  const before = (await saved()).grants[server.url].tokens;
  const called = await cli(["s", "echo", "--text", "again"]);
  expect(called).toMatchObject({ code: 0, stdout: "again", opened: [] });
  const after = (await saved()).grants[server.url].tokens;
  expect(after.refresh_token).not.toBe(before.refresh_token);
  expect(server.issued.refresh.has(before.refresh_token)).toBe(false);

  server.issued.refresh.clear();
  server.issued.access.clear();
  const again = await cli(["s", "echo", "--text", "back"]);
  expect(again).toMatchObject({ code: 0, stdout: "back" });
  expect(again.opened).toHaveLength(1);
});

it("prints the link off a terminal, refuses to sign in from serve, and logs out", async () => {
  const server = await authorizedServer({});
  await expect(
    callTool(navToolkit(nav), "browse", { target: server.url }),
  ).rejects.toThrow(
    `${server.url} needs sign-in; sign in from a terminal: mcpnav ${server.url}`,
  );
  const quiet = await cli([server.url], false);
  expect(quiet.code).toBe(0);
  expect(quiet.stderr).toMatch(/^Sign in to 127\.0\.0\.1:\d+: open http/);
  expect(await cli(["logout", server.url])).toMatchObject({
    code: 0,
    stdout: `signed out of ${server.url}`,
  });
  expect((await saved()).grants).toEqual({});
});
