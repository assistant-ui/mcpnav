import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  checkResourceAllowed,
  discoverOAuthServerInfo,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  OAuthError,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  type AuthorizationServerMetadata,
  type AuthProvider,
  type OAuthClientInformationFull,
  type OAuthTokens,
} from "@modelcontextprotocol/client";
import { NavError, withToken } from "./errors";
import { defaultHome, jsonFile } from "./store";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** A token this close to expiring is refreshed before it is sent. */
const EARLY_MS = 60_000;

/** Where a sign-in shows its link or code: stderr, and the browser when there is one. */
export type SignIn = {
  readonly stderr: (line: string) => void;
  readonly openUrl?: (url: string) => Promise<void>;
};

/** RFC 8628 §4 adds the device authorization endpoint to RFC 8414's metadata. */
type Metadata = AuthorizationServerMetadata & {
  readonly device_authorization_endpoint?: string;
};

type Client = {
  readonly metadata: Metadata;
  readonly info: OAuthClientInformationFull;
};

type Grant = {
  /** The authorization server, as `clients` keys it. */
  readonly issuer: string;
  readonly resource: string;
  readonly tokens: OAuthTokens;
  readonly expiresAt?: number;
};

type File = {
  readonly version: 1;
  /** mcpnav's registration with each authorization server. */
  readonly clients: Record<string, Client>;
  /** Each server's tokens, by its endpoint URL. */
  readonly grants: Record<string, Grant>;
};

const hostOf = (url: string) => new URL(url).host;

const grantOf = (
  issuer: string,
  resource: string,
  tokens: OAuthTokens,
): Grant => ({
  issuer,
  resource,
  tokens,
  ...(tokens.expires_in !== undefined
    ? { expiresAt: Date.now() + tokens.expires_in * 1000 }
    : {}),
});

const errorText = (json: unknown) => {
  const { error, error_description } = (json ?? {}) as Record<string, unknown>;
  return typeof error === "string"
    ? `${error}${typeof error_description === "string" ? ` (${error_description})` : ""}`
    : "no OAuth error";
};

const postForm = async (url: string, fields: Record<string, string>) => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(30_000),
  });
  const json: unknown = await response.json().catch(() => undefined);
  return { ok: response.ok, json: (json ?? {}) as Record<string, unknown> };
};

const loopback = async (port: number) => {
  const listen = (on: number) =>
    new Promise<Server>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(on, "127.0.0.1", () => resolve(server));
    });
  const server = await listen(port).catch((error: NodeJS.ErrnoException) => {
    if (port !== 0 && error.code === "EADDRINUSE") return listen(0);
    throw error;
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("no loopback port for the sign-in");
  return {
    server,
    redirectUrl: `http://127.0.0.1:${address.port}/callback`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
};

const PAGE = (text: string) =>
  `<!doctype html><meta charset="utf-8"><title>mcpnav</title><p style="font:16px system-ui;margin:3em">${text}</p>`;

/** The authorization server's redirect to the loopback server: its code, or why there is none. */
const callback = (server: Server, state: string, host: string) =>
  new Promise<URLSearchParams>((resolve, reject) => {
    const timeout = setTimeout(
      () =>
        reject(new NavError(`sign-in to ${host} timed out`, "unauthorized")),
      SIGN_IN_TIMEOUT_MS,
    );
    server.once("close", () => clearTimeout(timeout));
    server.on("request", (request, response) => {
      const params = new URL(request.url ?? "/", "http://127.0.0.1")
        .searchParams;
      if (
        !request.url?.startsWith("/callback") ||
        params.get("state") !== state
      ) {
        response.writeHead(404).end();
        return;
      }
      const ok = params.has("code") && !params.has("error");
      response
        .writeHead(ok ? 200 : 400, {
          "content-type": "text/html; charset=utf-8",
        })
        .end(
          PAGE(
            ok
              ? "Signed in. You can close this tab."
              : "Sign-in failed; mcpnav says why.",
          ),
        );
      clearTimeout(timeout);
      if (ok) resolve(params);
      else
        reject(
          new NavError(
            `sign-in to ${host} failed: ${errorText(Object.fromEntries(params))}`,
            "unauthorized",
          ),
        );
    });
  });

/** RFC 8628: the person approves a code on the authorization server's page, from any device. */
const deviceGrant = async (
  { metadata, info }: Client,
  options: { resource: string; scope?: string; host: string; show: SignIn },
): Promise<OAuthTokens> => {
  const { resource, scope, host, show } = options;
  const started = await postForm(metadata.device_authorization_endpoint!, {
    client_id: info.client_id,
    resource,
    ...(scope !== undefined ? { scope } : {}),
  });
  const {
    device_code,
    user_code,
    verification_uri,
    verification_uri_complete,
  } = started.json;
  if (
    !started.ok ||
    typeof device_code !== "string" ||
    typeof user_code !== "string" ||
    typeof verification_uri !== "string"
  )
    throw new NavError(
      `${host} refused the device sign-in: ${errorText(started.json)}`,
      "unauthorized",
    );
  show.stderr(
    typeof verification_uri_complete === "string"
      ? `Sign in to ${host}: open ${verification_uri_complete} and check it shows the code ${user_code}`
      : `Sign in to ${host}: open ${verification_uri} and enter the code ${user_code}`,
  );
  const until = Date.now() + Number(started.json.expires_in ?? 600) * 1000;
  let interval = Number(started.json.interval ?? 5) * 1000;
  while (Date.now() < until) {
    await sleep(interval);
    const polled = await postForm(metadata.token_endpoint, {
      grant_type: DEVICE_GRANT,
      device_code,
      client_id: info.client_id,
      resource,
    });
    if (polled.ok && typeof polled.json.access_token === "string")
      return polled.json as unknown as OAuthTokens;
    if (polled.json.error === "authorization_pending") continue;
    if (polled.json.error === "slow_down") {
      interval += 5000;
      continue;
    }
    throw new NavError(
      polled.json.error === "access_denied"
        ? `sign-in to ${host} was denied`
        : `sign-in to ${host} failed: ${errorText(polled.json)}`,
      "unauthorized",
    );
  }
  throw new NavError(`sign-in to ${host} expired`, "unauthorized");
};

/** Authorization code with PKCE: the browser comes back to the loopback server. */
const browserGrant = async (
  issuer: string,
  { metadata, info }: Client,
  listener: Awaited<ReturnType<typeof loopback>>,
  options: { resource: string; scope?: string; host: string; show: SignIn },
): Promise<OAuthTokens> => {
  const { resource, scope, host, show } = options;
  const state = randomUUID();
  const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
    metadata,
    clientInformation: info,
    redirectUrl: listener.redirectUrl,
    state,
    resource,
    ...(scope !== undefined ? { scope } : {}),
  });
  const returned = callback(listener.server, state, host);
  returned.catch(() => {});
  if (show.openUrl) {
    show.stderr(`Sign in to ${host}: opening ${authorizationUrl.href}`);
    await show.openUrl(authorizationUrl.href);
  } else show.stderr(`Sign in to ${host}: open ${authorizationUrl.href}`);
  const params = await returned;
  const iss = params.get("iss");
  return exchangeAuthorization(issuer, {
    metadata,
    clientInformation: info,
    authorizationCode: params.get("code")!,
    codeVerifier,
    redirectUri: listener.redirectUrl,
    resource,
    ...(iss !== null ? { iss } : {}),
  });
};

/** `fetch` with `auth`'s token, retried once after its 401 handling: for clients that take a fetch, not a provider. */
export const authorizedFetch =
  (auth: AuthProvider): typeof fetch =>
  async (input, init) => {
    const send = async () => {
      const headers = new Headers(init?.headers);
      const token = await auth.token();
      if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    };
    const response = await send();
    if (response.status !== 401 || !auth.onUnauthorized) return response;
    await auth.onUnauthorized({
      response,
      serverUrl: new URL(input instanceof Request ? input.url : input),
      fetchFn: fetch,
    });
    await response.body?.cancel();
    return send();
  };

/**
 * MCP OAuth for the servers mcpnav opens: each server's tokens in
 * `<home>/oauth.json` (owner-only), refreshed before they expire.
 */
export const oauthStore = (home = defaultHome()) => {
  const file = jsonFile<File>(home, "oauth.json", () => ({
    version: 1,
    clients: {},
    grants: {},
  }));
  const update = async (change: (current: File) => File) =>
    file.write(change(await file.read()));
  const setGrant = (url: string, grant: Grant | undefined) =>
    update((current) => {
      const { [url]: _old, ...grants } = current.grants;
      return {
        ...current,
        grants: grant ? { ...grants, [url]: grant } : grants,
      };
    });

  /** Another mcpnav's rotation of `used`, when one has happened since. */
  const rotated = async (url: string, used: Grant) => {
    const latest = (await file.read()).grants[url];
    return latest && latest.tokens.refresh_token !== used.tokens.refresh_token
      ? latest
      : undefined;
  };

  const rotate = async (url: string, used: Grant) => {
    const ahead = await rotated(url, used);
    if (ahead) return ahead;
    const client = (await file.read()).clients[used.issuer];
    const refreshToken = used.tokens.refresh_token;
    if (!client || refreshToken === undefined) return undefined;
    let tokens: OAuthTokens;
    try {
      tokens = await refreshAuthorization(used.issuer, {
        metadata: client.metadata,
        clientInformation: client.info,
        refreshToken,
        resource: used.resource,
      });
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error;
      const raced = await rotated(url, used);
      if (raced) return raced;
      await setGrant(url, undefined);
      return undefined;
    }
    const grant = grantOf(used.issuer, used.resource, tokens);
    await setGrant(url, grant);
    return grant;
  };

  const rotating = new Map<string, Promise<Grant | undefined>>();
  /** Rotates `used`'s refresh token, once at a time per server; undefined when the server won't, which forgets the grant. */
  const refresh = (url: string, used: Grant) => {
    let pending = rotating.get(url);
    if (!pending) {
      pending = rotate(url, used).finally(() => rotating.delete(url));
      rotating.set(url, pending);
    }
    return pending;
  };

  const token = async (url: string) => {
    const grant = (await file.read()).grants[url];
    if (!grant) return undefined;
    if (
      grant.expiresAt === undefined ||
      grant.expiresAt - EARLY_MS > Date.now()
    )
      return grant.tokens.access_token;
    return (await refresh(url, grant))?.tokens.access_token;
  };

  /** Finds the server's authorization server (RFC 9728), registers mcpnav there once, and signs in. */
  const signIn = async (
    url: string,
    challenge: ReturnType<typeof extractWWWAuthenticateParams>,
    show: SignIn,
  ) => {
    const host = hostOf(url);
    const found = await discoverOAuthServerInfo(url, {
      ...(challenge.resourceMetadataUrl
        ? { resourceMetadataUrl: challenge.resourceMetadataUrl }
        : {}),
    }).catch(() => undefined);
    const metadata: Metadata | undefined = found?.authorizationServerMetadata;
    if (!found || !metadata)
      throw new NavError(
        `${url} needs sign-in (401) and names no OAuth server; open it with a token: ${withToken(url)}`,
        "unauthorized",
      );
    const issuer = found.authorizationServerUrl;
    const named = found.resourceMetadata?.resource;
    if (
      named !== undefined &&
      !checkResourceAllowed({
        requestedResource: url,
        configuredResource: named,
      })
    )
      throw new NavError(
        `${url}'s resource metadata is for ${named}; mcpnav won't sign in to it for ${url}`,
        "unauthorized",
      );
    const resource = named ?? url;
    const scope =
      challenge.scope ?? found.resourceMetadata?.scopes_supported?.join(" ");
    const device =
      metadata.device_authorization_endpoint !== undefined &&
      (metadata.grant_types_supported ?? []).includes(DEVICE_GRANT);
    const takesDevice = (info: OAuthClientInformationFull) =>
      device && (info.grant_types ?? []).includes(DEVICE_GRANT);

    const stored = (await file.read()).clients[issuer];
    const listener = await loopback(
      stored ? Number(new URL(stored.info.redirect_uris[0]!).port) : 0,
    );
    try {
      let client = stored;
      if (
        !client ||
        (!takesDevice(client.info) &&
          !client.info.redirect_uris.includes(listener.redirectUrl))
      ) {
        if (!metadata.registration_endpoint)
          throw new NavError(
            `${hostOf(issuer)} doesn't let mcpnav register itself; open ${url} with a token: ${withToken(url)}`,
            "unauthorized",
          );
        const info = await registerClient(issuer, {
          metadata,
          clientMetadata: {
            client_name: "mcpnav",
            redirect_uris: [listener.redirectUrl],
            grant_types: [
              "authorization_code",
              "refresh_token",
              ...(device ? [DEVICE_GRANT] : []),
            ],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          },
          ...(scope !== undefined ? { scope } : {}),
        });
        client = { metadata, info };
        const registered = client;
        await update((current) => ({
          ...current,
          clients: { ...current.clients, [issuer]: registered },
        }));
      }
      const options = {
        resource,
        host,
        show,
        ...(scope !== undefined ? { scope } : {}),
      };
      const tokens = takesDevice(client.info)
        ? await deviceGrant(client, options)
        : await browserGrant(issuer, client, listener, options);
      await setGrant(url, grantOf(issuer, resource, tokens));
      show.stderr(`Signed in to ${host}.`);
    } finally {
      listener.close();
    }
  };

  return {
    path: file.path,
    /** Sends `url` its token, and on a 401 refreshes it or signs in through `show` (without it, fails). */
    provider: (url: string, show?: SignIn): AuthProvider => {
      let settled: Promise<void> | undefined;
      return {
        token: () => token(url),
        // One refresh or sign-in per connection: a 401 after it is the server's answer.
        onUnauthorized: ({ response }) =>
          (settled ??= (async () => {
            const grant = (await file.read()).grants[url];
            if (grant && (await refresh(url, grant))) return;
            if (!show)
              throw new NavError(
                `${url} needs sign-in; sign in from a terminal: mcpnav ${url}`,
                "unauthorized",
              );
            await signIn(url, extractWWWAuthenticateParams(response), show);
          })()),
      };
    },
    /** Forgets `url`'s tokens; false when there were none. */
    forget: async (url: string) => {
      if (!(url in (await file.read()).grants)) return false;
      await setGrant(url, undefined);
      return true;
    },
  };
};

export type OAuthStore = ReturnType<typeof oauthStore>;
