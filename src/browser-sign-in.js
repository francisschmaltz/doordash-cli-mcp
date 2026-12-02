import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import express from "express";

import { DoorDashCliError, runDoorDashTokenExport } from "./dd-cli.js";

const SIGN_IN_PATH = "/auth/doordash/:id";
const DOORDASH_AUTHORIZE = "https://identity.doordash.com/authorize";
const DOORDASH_CALLBACK = "http://localhost:4180/oauth2/callback";
const SESSION_TTL_MS = 10 * 60 * 1_000;
const MAX_SESSIONS = 16;
const EXPIRED = "This sign-in link has expired or already been used. Start a new sign-in in your MCP client.";

function getBrowserOrigin(value) {
  const url = new URL(value);
  const isLocalHttp = url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!isLocalHttp && url.protocol !== "https:") || url.pathname !== "/" ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("DD_MCP_BROWSER_URL must be an HTTPS origin or a local HTTP origin.");
  }
  return url.origin;
}

function page(res, status, message, signInUrl) {
  // The CLI URL has a fixed HTTPS destination. Escape it for the href attribute.
  const link = signInUrl?.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  res.status(status).type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>DoorDash sign-in</title>
  <link rel="stylesheet" href="/auth/doordash/styles.css">
</head>
<body class="login-page">
  <main class="login-shell">
    <section class="login-panel" aria-labelledby="sign-in-title">
      <h1 id="sign-in-title">DoorDash sign-in</h1>
      <p>${message}</p>
      ${link ? `<p><a href="${link}" target="_blank" rel="noopener noreferrer">Open DoorDash sign-in</a></p>
      <p>After signing in, DoorDash sends the new tab to localhost. A connection error there is expected. Copy the full address, then return here.</p>
      <form class="login-form" method="post" autocomplete="off">
        <label for="callback-url">Address from the DoorDash tab</label>
        <input id="callback-url" name="callback_url" type="url" maxlength="8192" spellcheck="false" required>
        <button class="button button-primary" type="submit">Complete sign-in</button>
      </form>` : ""}
    </section>
  </main>
</body>
</html>`);
}

function readCallback(value, expectedState) {
  if (typeof value !== "string" || value.length > 8_192) return null;
  const url = URL.parse(value.trim());
  const codes = url?.searchParams.getAll("code");
  const states = url?.searchParams.getAll("state");
  if (!url || url.origin + url.pathname !== DOORDASH_CALLBACK || url.username ||
      url.password || url.hash || url.searchParams.has("error") ||
      codes.length !== 1 || !codes[0] || states.length !== 1 || states[0] !== expectedState) {
    return null;
  }
  return url.href;
}

export function createBrowserSignIn({
  browserUrl,
  assertAccess,
  saveCredential,
  timeoutMs,
  runTokenExport = runDoorDashTokenExport
}) {
  const origin = getBrowserOrigin(browserUrl);
  const sessions = new Map();
  const router = express.Router();

  async function removeSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    if (session.directory) {
      await rm(session.directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function start(token) {
    if (sessions.size >= MAX_SESSIONS) {
      throw new DoorDashCliError("Too many sign-ins are pending. Try again in a few minutes.", {
        code: "SIGN_IN_BUSY"
      });
    }
    const id = randomBytes(32).toString("base64url");
    const session = { token };
    sessions.set(id, session);
    try {
      session.directory = await mkdtemp(path.join(os.tmpdir(), "dd-mcp-sign-in-"));
      session.expiresAt = Date.now() + SESSION_TTL_MS;
      const { data } = await runTokenExport({ directory: session.directory, timeoutMs });
      const url = typeof data === "string" ? URL.parse(data) : null;
      if (!url || url.origin + url.pathname !== DOORDASH_AUTHORIZE || url.username ||
          url.password || url.hash || url.searchParams.get("redirect_uri") !== DOORDASH_CALLBACK ||
          url.searchParams.get("code_challenge_method") !== "S256" ||
          !url.searchParams.get("code_challenge") || !url.searchParams.get("state")) {
        throw new Error("Unexpected DoorDash authorization URL.");
      }
      session.signInUrl = url.href;
      session.state = url.searchParams.get("state");
      session.timer = setTimeout(() => void removeSession(id), session.expiresAt - Date.now());
      session.timer.unref();
      return new URL(`/auth/doordash/${id}`, origin).href;
    } catch {
      await removeSession(id);
      throw new DoorDashCliError("Could not start DoorDash browser sign-in. Check that the server is running DoorDash CLI v0.2.6.", {
        code: "SIGN_IN_START_FAILED"
      });
    }
  }

  router.use("/auth/doordash", (_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    });
    next();
  });

  router.get(SIGN_IN_PATH, (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session?.signInUrl || session.finishing || session.expiresAt <= Date.now()) {
      return page(res, 410, EXPIRED);
    }
    return page(res, 200, "Open DoorDash in a new tab and sign in with the account you want this MCP server to use.", session.signInUrl);
  });

  router.post(SIGN_IN_PATH, express.urlencoded({ extended: false, limit: "32kb", parameterLimit: 1 }), async (req, res) => {
    const { id } = req.params;
    const session = sessions.get(id);
    if (!session?.signInUrl || session.finishing || session.expiresAt <= Date.now()) {
      return page(res, 410, EXPIRED);
    }
    if (!req.is("application/x-www-form-urlencoded") || req.get("Sec-Fetch-Site") === "cross-site") {
      return page(res, 400, "Complete sign-in from the original sign-in page.");
    }
    const callbackUrl = readCallback(req.body?.callback_url, session.state);
    if (!callbackUrl) {
      return page(res, 400, "That address does not match this sign-in. Paste the full localhost address from the DoorDash tab.", session.signInUrl);
    }

    session.finishing = true;
    clearTimeout(session.timer);
    let status = 200;
    let message = "DoorDash is connected. You can close this tab and return to your MCP client.";
    try {
      await assertAccess(session.token);
      const { data } = await runTokenExport({ directory: session.directory, callbackUrl, timeoutMs });
      if (typeof data?.access_token !== "string") throw new Error("DoorDash did not return a token.");
      await saveCredential(data.access_token, () => assertAccess(session.token));
    } catch (error) {
      const revoked = error?.details?.code === "MCP_ACCESS_REVOKED";
      status = revoked ? 403 : 502;
      message = revoked
        ? EXPIRED
        : "Could not complete DoorDash sign-in. Start a new sign-in in your MCP client.";
    } finally {
      await removeSession(id);
    }
    return page(res, status, message);
  });

  router.use("/auth/doordash", (_error, _req, res, _next) => {
    page(res, 400, "The sign-in form was invalid. Return to the original sign-in page and try again.");
  });

  async function close() {
    await Promise.all([...sessions.keys()].map(removeSession));
  }

  return { router, start, close };
}
