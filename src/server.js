import { existsSync } from "node:fs";

import { createDoorDashApp } from "./app.js";
import { SecurityStore } from "./security-store.js";
import { DoorDashCredentialManager } from "./doordash-credentials.js";

if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

const HOST = process.env.HOST || "127.0.0.1";
const PORT = parsePort(process.env.PORT || "8787");
const CLI_TIMEOUT_MS = parseTimeout(process.env.DD_CLI_TIMEOUT_MS || "120000");
const ADMIN_ACCESS_TOKEN = parseAdminAccessToken(
  process.env.ADMIN_ACCESS_TOKEN
);

function parsePort(value) {
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid PORT: ${value}`);
  }
  return port;
}

function parseTimeout(value) {
  const timeout = Number.parseInt(value, 10);
  if (!Number.isInteger(timeout) || timeout < 1_000 || timeout > 600_000) {
    throw new Error(`Invalid DD_CLI_TIMEOUT_MS: ${value}`);
  }
  return timeout;
}

function parseAdminAccessToken(value) {
  if (typeof value !== "string" || value.length < 16) {
    throw new Error(
      "ADMIN_ACCESS_TOKEN must contain at least 16 characters. Set it in .env."
    );
  }
  return value;
}

const securityStore = new SecurityStore({
  databaseUrl: process.env.DATABASE_URL,
  databaseSsl: process.env.DATABASE_SSL,
  databaseSslRejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED
});
await securityStore.initialize();
const credentialManager = new DoorDashCredentialManager({
  securityStore,
  timeoutMs: CLI_TIMEOUT_MS
});
await credentialManager.initialize();
const { app, mcpHandler, closeBrowserSignIn } = createDoorDashApp({
  securityStore,
  credentialManager,
  adminAccessToken: ADMIN_ACCESS_TOKEN,
  browserUrl: process.env.DD_MCP_BROWSER_URL || `http://127.0.0.1:${PORT}`,
  toolPrefix: process.env.DD_MCP_TOOL_PREFIX,
  cliTimeoutMs: CLI_TIMEOUT_MS
});

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`DoorDash MCP listening on http://${HOST}:${PORT}/mcp`);
  console.log("MCP bearer authentication required");
  console.log(`Admin UI available at http://${HOST}:${PORT}/`);
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  httpServer.close(async () => {
    await mcpHandler.close();
    await closeBrowserSignIn();
    await securityStore.close();
    process.exit(0);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
