import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import test from "node:test";

import { createDoorDashApp } from "../src/app.js";
import { MemorySecurityStore } from "./helpers/memory-security-store.js";

test("MCP browser sign-in binds the callback to a single session and keeps credentials out of responses", async (t) => {
  const store = new MemorySecurityStore({ credential: null });
  const bearer = store.createToken({ name: "Test MCP client" });
  const starts = [];
  const finishes = [];
  const exportedToken = "test-exported-token";
  const rejectedToken = "test-rejected-token";
  let revokeDuringValidation = false;
  const { app, mcpHandler, closeBrowserSignIn } = createDoorDashApp({
    adminAccessToken: "test-admin-secret",
    securityStore: store,
    browserUrl: "https://private-doordash.example",
    runCli: async (args, options) => {
      assert.deepEqual(args, ["address", "list"]);
      assert.equal(options.accessToken, revokeDuringValidation ? rejectedToken : exportedToken);
      if (revokeDuringValidation) store.revokeToken(bearer.id);
      return { data: { addresses: [] } };
    },
    runTokenExport: async ({ directory, callbackUrl }) => {
      if (callbackUrl) {
        finishes.push({ directory, callbackUrl });
        return { data: { access_token: finishes.length === 1 ? exportedToken : rejectedToken } };
      }
      const state = `state-${starts.length}`;
      starts.push({ directory, state });
      const url = new URL("https://identity.doordash.com/authorize");
      url.search = new URLSearchParams({
        redirect_uri: "http://localhost:4180/oauth2/callback",
        state,
        code_challenge: "challenge",
        code_challenge_method: "S256"
      });
      return { data: url.href };
    }
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await mcpHandler.close();
    await closeBrowserSignIn();
  });
  await once(server, "listening");
  const localOrigin = `http://127.0.0.1:${server.address().port}`;
  let id = 0;

  async function tool(args, token = bearer.token) {
    return fetch(`${localOrigin}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-11-25",
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: { name: "doordash_auth", arguments: args }
      })
    });
  }

  async function result(response) {
    assert.equal(response.status, 200);
    const body = await response.text();
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(data ? data.slice(6) : body).result;
  }

  async function start() {
    const response = await result(await tool({ start_browser_sign_in: true }));
    const url = new URL(response.structuredContent.sign_in_url);
    assert.equal(url.origin, "https://private-doordash.example");
    assert.ok(response.content[0].text.includes(`[Sign in to DoorDash](${url.href})`));
    assert.doesNotMatch(JSON.stringify(response), /identity\.doordash\.com|code_challenge/);
    return localOrigin + url.pathname;
  }

  function callback(state) {
    return `http://localhost:4180/oauth2/callback?code=private-callback-code&state=${state}`;
  }

  function finish(url, address) {
    return fetch(url, {
      method: "POST",
      body: new URLSearchParams({ callback_url: address })
    });
  }

  assert.equal((await tool({ start_browser_sign_in: true }, null)).status, 401);
  const firstUrl = await start();
  const secondUrl = await start();
  assert.notEqual(firstUrl, secondUrl);
  const first = await fetch(firstUrl);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("Cache-Control"), "no-store");
  assert.equal(first.headers.get("Referrer-Policy"), "no-referrer");
  assert.match(await first.text(), /https:\/\/identity\.doordash\.com\/authorize/);
  assert.equal((await fetch(`${localOrigin}/auth/doordash/styles.css`)).status, 200);
  assert.equal((await fetch(`${localOrigin}/api/status`)).status, 401);

  assert.equal((await finish(firstUrl, callback(starts[1].state))).status, 400);
  assert.equal(finishes.length, 0);
  const completed = await finish(firstUrl, callback(starts[0].state));
  assert.equal(completed.status, 200);
  const page = await completed.text();
  assert.match(page, /DoorDash is connected/);
  assert.doesNotMatch(page, /test-exported-token|private-callback-code/);
  assert.deepEqual(finishes[0], {
    directory: starts[0].directory,
    callbackUrl: callback(starts[0].state)
  });
  assert.equal(store.getCredential().accessToken, exportedToken);
  assert.equal((await result(await tool({}))).structuredContent.authenticated, true);
  assert.equal((await finish(firstUrl, callback(starts[0].state))).status, 410);
  assert.equal(finishes.length, 1);

  revokeDuringValidation = true;
  assert.equal((await finish(secondUrl, callback(starts[1].state))).status, 403);
  assert.equal(store.getCredential().accessToken, exportedToken);
  assert.equal((await fetch(secondUrl)).status, 410);
  for (const { directory } of starts) {
    await assert.rejects(stat(directory), { code: "ENOENT" });
  }
});
