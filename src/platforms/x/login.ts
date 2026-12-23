import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import type { Clock } from "../../clock.ts";
import { type Secrets, ToolError } from "../../errors.ts";
import { Store } from "../../store.ts";
import type { XConfig } from "./config.ts";
import { type Login, missingScopes, receive, requestToken, SCOPES, whoAmI } from "./session.ts";

/** Must be entered in the X app exactly as `http://127.0.0.1:8721/callback`. */
const PORT = 8721;
const TIMEOUT_MS = 10 * 60_000;

export interface Terminal {
  print(line: string): void;
  /** Where a person can paste the address that the browser ended up at. */
  input: NodeJS.ReadableStream;
  /** Only a convenience, so it must not fail. */
  openBrowser(url: string): void;
}

export function openBrowser(url: string): void {
  const [command, ...args] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler"] : ["xdg-open"];
  const child = spawn(command!, [...args, url], { stdio: "ignore", detached: true });
  child.on("error", () => undefined); // there may be no browser here
  child.unref();
}

export const openStore = (config: XConfig) => new Store({ stateDir: config.stateDir, userId: config.userId, idName: "X user ID" });

/**
 * Waits until X sends the browser back with a code, to the loopback address or, from a browser on another computer,
 * through a pasted address. Anything without this login's `state` is not an answer to it.
 */
function waitForCode({ print, input }: Terminal, state: string, port: number, timeoutMs: number, onReady: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      lines.close();
      settle();
    };
    /** Returns whether these were the parameters of an answer to this login. */
    const accept = (params: URLSearchParams): boolean => {
      const [code, error] = [params.get("code"), params.get("error")];
      if (params.get("state") !== state || (!code && !error)) return false;
      if (code) finish(() => resolve(code));
      else finish(() => reject(new ToolError("LOGIN_DENIED", `X did not give access (${error!.slice(0, 100)}). Nothing was stored.`)));
      return true;
    };
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "GET" || url.pathname !== "/callback") return void response.writeHead(404, { connection: "close" }).end();
      const matches = url.searchParams.get("state") === state;
      response.writeHead(matches ? 200 : 400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", connection: "close" });
      response.end(matches ? "Received. The terminal shows the result. You can close this page.\n" : "This does not belong to the login that is running.\n", () => {
        if (!accept(url.searchParams)) print("An answer that does not belong to this login was ignored.");
      });
    });
    const lines = createInterface({ input });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      const pasted = URL.canParse(line.trim()) ? new URL(line.trim()).searchParams : new URLSearchParams();
      if (!accept(pasted)) print("That is not the complete address of this login. It starts with http://127.0.0.1 and contains state= and code=.");
    });
    const timer = setTimeout(() => finish(() => reject(new ToolError("LOGIN_TIMED_OUT", "Nobody approved the login in time. Nothing was stored. Start it again."))), timeoutMs);
    server.on("error", (error: NodeJS.ErrnoException) => finish(() => reject(new ToolError("CALLBACK_PORT_UNAVAILABLE",
      `Port ${port} on 127.0.0.1 cannot be used (${error.code}). It is part of the callback URL, so close the program that uses it, perhaps another login, and start again.`))));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, onReady);
  });
}

/** Lets a person log in, and stores the tokens only if they belong to the configured account. */
export async function login(
  config: XConfig, secrets: Secrets, clock: Clock, terminal: Terminal, { port = PORT, timeoutMs = TIMEOUT_MS } = {},
): Promise<string[]> {
  if (config.clientSecret) secrets.add(config.clientSecret);
  // A state folder that cannot be used is found before anyone logs in. A new one is made only for the right account.
  let store = existsSync(config.stateDir) ? openStore(config) : undefined;
  try {
    const [state, verifier] = [randomBytes(32).toString("base64url"), randomBytes(48).toString("base64url")];
    const callback = `http://127.0.0.1:${port}/callback`;
    const address = `https://x.com/i/oauth2/authorize?${new URLSearchParams({
      response_type: "code", client_id: config.clientId, redirect_uri: callback, scope: SCOPES.join(" "), state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    })}`.replaceAll("+", "%20");
    const code = await waitForCode(terminal, state, port, timeoutMs, () => {
      terminal.print([
        `Log in to X for the profile "${config.profile}" (user ID ${config.userId}).`,
        "First check in the browser that you are signed in to X as that account. Then open:", "", address, "",
        "If the browser is on another computer, it ends on a page that cannot be loaded. Copy the address of",
        "that page and paste it here, followed by Enter. X accepts it for only 30 seconds.",
      ].join("\n"));
      terminal.openBrowser(address);
    });
    const sentAt = clock.now();
    const received = receive(await requestToken(config, {
      grant_type: "authorization_code", code, redirect_uri: callback, code_verifier: verifier,
    }), config, secrets, sentAt);
    const missing = missingScopes(received.scopes);
    if (missing.length) throw new ToolError("MISSING_PERMISSIONS", `X did not grant ${missing.join(", ")}. Nothing was stored.`, { missing });
    const { id, username } = await whoAmI(`Bearer ${received.accessToken}`);
    if (id !== config.userId) {
      throw new ToolError("IDENTITY_MISMATCH",
        `You logged in as @${username} (user ID ${id}), but X_USER_ID is ${config.userId}. Nothing was stored. ` +
        "Switch to the right account in the browser and start again, or correct X_USER_ID if this is the account you want.");
    }
    store ??= openStore(config);
    // A server that is just refreshing the old login finishes first, so it cannot overwrite the new one.
    await store.withLock("token", 60_000, async () => store!.saveToken<Login>(received));
    return [`Logged in as @${username} (${id}).`, `permissions  ${received.scopes.join(", ")}`, `state        ${config.stateDir}`];
  } finally {
    store?.close();
  }
}
