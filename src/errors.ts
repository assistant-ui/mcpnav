/** `usage` exits 2, `unauthorized` 3, anything else 1. */
export class NavError extends Error {
  readonly code: "usage" | "unauthorized" | "not_found" | "error";
  constructor(message: string, code: NavError["code"]) {
    super(message);
    this.name = "NavError";
    this.code = code;
  }
}

export const exitCodeOf = (code: NavError["code"]) =>
  code === "usage" ? 2 : code === "unauthorized" ? 3 : 1;

/** The way in for a server mcpnav can't sign in to. */
export const withToken = (url: string) =>
  `mcpnav open <name> ${url} --header-file <path|->, with a line "Authorization: Bearer <token>"`;
