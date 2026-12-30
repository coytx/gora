import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getRuntime } from '../runtime';
import { isDemoMode } from './demo';
import {
  getMcpServerConfig,
  GLOBAL_MCP_PATH,
  readClaudeConfig,
  resolveProjectPathFromWorktree,
  updateClaudeConfigAtomic,
  updateMcpServerConfig,
} from './claude-config';
import { getClaudeShellEnvironment } from './claude/env';
import { CraftOAuth, fetchOAuthMetadata, getMcpBaseUrl, type OAuthMetadata, type OAuthTokens } from './oauth';
import { discoverPluginMcpServers } from './plugins';
import { checkMcpStdioAvailability, type McpStdioCommand, type McpStdioAvailability } from './mcp-stdio-availability';
import { getMcpCredentialStore } from './mcp-policy/store';


/**
 * Fetch tools from an MCP server using the official MCP SDK
 * @param serverUrl The MCP server URL
 * @param accessToken Optional access token (not needed for public MCPs)
 */
export interface McpToolInfo {
  name: string;
  description?: string;
}

export async function fetchMcpTools(
  serverUrl: string,
  headers?: Record<string, string>
): Promise<McpToolInfo[]> {
  if (isDemoMode()) return [];
  let client: Client | null = null;
  let transport: StreamableHTTPClientTransport | null = null;

  try {
    client = new Client({
      name: 'gora-desktop',
      version: '1.0.0',
    });

    const requestInit: RequestInit = {};
    if (headers && Object.keys(headers).length > 0) {
      requestInit.headers = { ...headers };
    }

    transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
      requestInit,
    });

    await client.connect(transport);

    const result = await client.listTools();
    const tools = result.tools || [];

    console.log(`[MCP] Fetched ${tools.length} tools via SDK`);
    return tools.map(t => ({ name: t.name, description: t.description }));
  } catch (error) {
    console.error('[MCP] Failed to fetch tools:', error);
    return [];
  } finally {
    // Clean up the connection
    try {
      if (transport) {
        await transport.close();
      }
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Sensitive env vars to filter out when spawning MCP subprocesses
 */
const BLOCKED_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'OPENAI_API_KEY',
];

function getMcpStdioEnvironment(config: McpStdioCommand): Record<string, string> {
  const safeEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(getClaudeShellEnvironment())) {
    if (!BLOCKED_ENV_VARS.includes(key)) safeEnv[key] = value;
  }
  return { ...safeEnv, ...config.env };
}

export function getMcpStdioDiscoveryAvailability(config: McpStdioCommand): McpStdioAvailability {
  return checkMcpStdioAvailability(config, {
    cwd: process.cwd(),
    env: { ...getDefaultEnvironment(), ...getMcpStdioEnvironment(config) },
  });
}

/**
 * Fetch tools from a stdio-based MCP server
 * Uses shell environment to ensure proper PATH (homebrew, nvm, etc.) in production
 */
export async function fetchMcpToolsStdio(config: {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}): Promise<McpToolInfo[]> {
  if (isDemoMode()) return [];
  let transport: StdioClientTransport | null = null;

  try {
    // Match the official transport's default environment merge exactly. The
    // discovery transport has no cwd override, so its cwd is process.cwd().
    const env = getMcpStdioEnvironment(config);
    const availability = checkMcpStdioAvailability(config, {
      cwd: process.cwd(), env: { ...getDefaultEnvironment(), ...env },
    });
    if (!availability.available) return [];

    const client = new Client({
      name: 'gora-desktop',
      version: '1.0.0',
    });

    transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env,
    });

    await client.connect(transport);
    const result = await client.listTools();
    const tools = result.tools || [];

    console.log(`[MCP] Fetched ${tools.length} tools via stdio`);
    return tools.map(t => ({ name: t.name, description: t.description }));
  } catch (error) {
    console.error('[MCP] Failed to fetch tools via stdio:', error);
    return [];
  } finally {
    try {
      if (transport) {
        await transport.close();
      }
    } catch {
      // Ignore close errors
    }
  }
}

import { AUTH_SERVER_PORT, IS_DEV } from '../constants';

const OAUTH_TIMEOUT_MS = 5 * 60 * 1000;

function getMcpOAuthRedirectUri(): string {
  return IS_DEV
    ? `http://localhost:${AUTH_SERVER_PORT}/callback`
    : `http://127.0.0.1:${AUTH_SERVER_PORT}/callback`;
}

/**
 * A login for one project's own credential (Settings → MCP → «Авторизация» →
 * «Отдельная для каждого проекта»): the tokens go to Gora's encrypted MCP
 * credential store under the policy key, not into ~/.claude.json. The caller
 * resolves the server URL from the server's definition.
 */
export interface McpProjectOAuthTarget {
  key: string;
  projectPath: string;
  serverUrl: string;
}

interface PendingOAuth {
  serverName: string;
  projectPath: string;
  credential?: McpProjectOAuthTarget;
  codeVerifier: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  resolve: (result: { success: boolean; error?: string }) => void;
  timeoutId: NodeJS.Timeout;
}

const pendingOAuthFlows = new Map<string, PendingOAuth>();

/** Outcome of a flow by `state`, kept a while after it finished so a desktop can poll it (S16). */
export type McpOAuthFlowStatus =
  | { status: 'pending' }
  | { status: 'success' }
  | { status: 'error'; error: string }
  | { status: 'unknown' };

const FLOW_OUTCOME_RETENTION_MS = 10 * 60 * 1000;
const flowOutcomes = new Map<string, { outcome: McpOAuthFlowStatus; expiresAt: number }>();

function rememberFlowOutcome(state: string, outcome: McpOAuthFlowStatus): void {
  const now = Date.now();
  for (const [key, entry] of flowOutcomes) if (entry.expiresAt <= now) flowOutcomes.delete(key);
  flowOutcomes.set(state, { outcome, expiresAt: now + FLOW_OUTCOME_RETENTION_MS });
}

export function getMcpOAuthFlow(state: string): McpOAuthFlowStatus {
  if (pendingOAuthFlows.has(state)) return { status: 'pending' };
  const entry = flowOutcomes.get(state);
  if (!entry || entry.expiresAt <= Date.now()) return { status: 'unknown' };
  return entry.outcome;
}

export function hasPendingMcpOAuth(state: string): boolean {
  return pendingOAuthFlows.has(state);
}

/**
 * Start MCP OAuth flow for a server: prepare it, open the browser on this
 * runtime and wait for the callback (local mode).
 */
export async function startMcpOAuth(
  serverName: string,
  projectPath: string,
  options: { credential?: McpProjectOAuthTarget } = {}
): Promise<{ success: boolean; error?: string }> {
  const begun = await beginMcpOAuth(serverName, projectPath, options);
  if (!begun.success) return { success: false, error: begun.error };

  // Open browser
  getRuntime().native.openExternal(begun.authUrl).catch((error: unknown) => {
    console.error('[mcp-auth] Failed to open browser for authorization:', error);
  });
  return begun.result;
}

/**
 * Prepare an MCP OAuth flow without opening a browser (server half of the
 * split, S16): fetches OAuth metadata from the .well-known endpoint, stores
 * the pending flow and returns the URL the owner's browser must visit. The
 * callback arrives through `handleMcpOAuthCallback` (locally or relayed by a
 * desktop); `result` resolves with it or with the timeout.
 */
export async function beginMcpOAuth(
  serverName: string,
  projectPath: string,
  options: { credential?: McpProjectOAuthTarget } = {}
): Promise<
  | { success: true; authUrl: string; state: string; result: Promise<{ success: boolean; error?: string }> }
  | { success: false; error: string }
> {
  // 1. Read server config from ~/.claude.json (a project login brings its URL)
  let serverConfig: { url?: string } | undefined = options.credential
    ? { url: options.credential.serverUrl }
    : getMcpServerConfig(await readClaudeConfig(), projectPath, serverName);

  // Fallback: check plugin MCP servers if not found in ~/.claude.json
  if (!serverConfig?.url && !options.credential) {
    const pluginMcpConfigs = await discoverPluginMcpServers();
    for (const pluginConfig of pluginMcpConfigs) {
      if (pluginConfig.mcpServers[serverName]) {
        serverConfig = pluginConfig.mcpServers[serverName];
        // Save plugin server config to ~/.claude.json so token storage works
        await updateClaudeConfigAtomic((cfg) => {
          return updateMcpServerConfig(cfg, GLOBAL_MCP_PATH, serverName, {
            url: serverConfig!.url,
            type: serverConfig!.url?.endsWith('/sse') ? 'sse' : 'http',
            authType: 'oauth',
          });
        });
        break;
      }
    }
  }

  if (!serverConfig?.url) {
    return { success: false, error: `MCP server "${serverName}" URL not configured` };
  }

  // 2. Use CraftOAuth for OAuth logic
  const redirectUri = getMcpOAuthRedirectUri();
  const oauth = new CraftOAuth(
    { mcpBaseUrl: getMcpBaseUrl(serverConfig.url), redirectUri },
    { onStatus: (msg) => console.log(`[MCP OAuth] ${msg}`), onError: (err) => console.error(`[MCP OAuth] ${err}`) }
  );

  // 3. Start OAuth flow (fetches metadata from .well-known, then gets auth URL)
  let authFlowResult;
  try {
    authFlowResult = await oauth.startAuthFlow();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[MCP OAuth] Failed to start auth flow: ${msg}`);
    return { success: false, error: msg };
  }

  const { authUrl, state, codeVerifier, tokenEndpoint, clientId, clientSecret } = authFlowResult;

  // 4. Store pending flow; the callback (or the timeout) settles `result`.
  const result = new Promise<{ success: boolean; error?: string }>((resolve) => {
    const settle = (outcome: { success: boolean; error?: string }) => {
      rememberFlowOutcome(
        state,
        outcome.success ? { status: 'success' } : { status: 'error', error: outcome.error ?? 'OAuth failed' }
      );
      resolve(outcome);
    };
    const timeoutId = setTimeout(() => {
      pendingOAuthFlows.delete(state);
      settle({ success: false, error: 'OAuth timeout' });
    }, OAUTH_TIMEOUT_MS);

    pendingOAuthFlows.set(state, {
      serverName,
      projectPath,
      credential: options.credential,
      codeVerifier,
      tokenEndpoint,
      clientId,
      clientSecret,
      redirectUri,
      resolve: settle,
      timeoutId,
    });
  });
  return { success: true, authUrl, state, result };
}

/**
 * Handle OAuth callback from deeplink
 */
export async function handleMcpOAuthCallback(code: string, state: string): Promise<void> {
  const pending = pendingOAuthFlows.get(state);
  if (!pending) {
    console.warn(`[MCP OAuth] No pending flow for state: ${state.slice(0, 8)}...`);
    return;
  }

  clearTimeout(pending.timeoutId);
  pendingOAuthFlows.delete(state);

  try {
    // 1. Get server URL for CraftOAuth
    const serverUrl = pending.credential?.serverUrl
      ?? getMcpServerConfig(await readClaudeConfig(), pending.projectPath, pending.serverName)?.url;

    if (!serverUrl) {
      throw new Error(`Server URL not found for ${pending.serverName}`);
    }

    // 2. Use CraftOAuth to exchange code for tokens
    const oauth = new CraftOAuth(
      { mcpBaseUrl: getMcpBaseUrl(serverUrl), redirectUri: pending.redirectUri },
      { onStatus: () => {}, onError: () => {} }
    );

    const tokens = await oauth.completeAuthFlow(
      code,
      pending.codeVerifier,
      pending.tokenEndpoint,
      pending.clientId,
      pending.clientSecret
    );

    // 3. Save to ~/.claude.json, or a project's own login to Gora's credential store
    if (pending.credential) {
      await getMcpCredentialStore().set(pending.credential.key, pending.credential.projectPath, {
        oauth: { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, clientId: pending.clientId, expiresAt: tokens.expiresAt },
      });
    } else {
      await saveTokensToClaudeJson(pending.serverName, pending.projectPath, tokens, pending.clientId);
    }

    // 4. Notify renderer (tools will be fetched on demand via tRPC). The
    //    desktop shell (src/main/index.ts) subscribes to this event and brings
    //    the main window to the front; a headless server has no window.
    getRuntime().events.publish('mcp-auth-completed', {
      serverName: pending.serverName,
      projectPath: pending.projectPath,
      success: true,
    });

    pending.resolve({ success: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    pending.resolve({ success: false, error: msg });
  }
}


/**
 * Check if MCP token needs refresh (within 5 minutes of expiry)
 */
function needsRefresh(expiresAt: number | undefined): boolean {
  if (!expiresAt) return false;
  const fiveMinutes = 5 * 60 * 1000;
  return Date.now() > expiresAt - fiveMinutes;
}

/** One refresh per stored token at a time: a provider that rotates refresh tokens may revoke the grant when one is sent twice. */
const tokenRefreshes = new Map<string, Promise<string | null>>();
/** How long a caller (a turn start) waits for the token endpoint. The request goes on and saves what it gets. */
const REFRESH_WAIT_MS = 10_000;

/**
 * Refresh MCP OAuth token for a server
 * Returns the new access token, or null if refresh fails or takes too long
 */
export async function refreshMcpToken(
  serverName: string,
  projectPath: string
): Promise<string | null> {
  try {
    const config = await readClaudeConfig();
    let resolvedProjectPath = projectPath;

    // Fallback to global MCP servers if not found or missing URL in project scope.
    if (!getMcpServerConfig(config, projectPath, serverName)?.url && getMcpServerConfig(config, GLOBAL_MCP_PATH, serverName)?.url) {
      resolvedProjectPath = GLOBAL_MCP_PATH;
    }
    if (resolvedProjectPath !== GLOBAL_MCP_PATH) {
      resolvedProjectPath = resolveProjectPathFromWorktree(resolvedProjectPath) || resolvedProjectPath;
    }

    const key = `${resolvedProjectPath}\n${serverName}`;
    let refresh = tokenRefreshes.get(key);
    if (!refresh) {
      refresh = refreshStoredToken(serverName, resolvedProjectPath).finally(() => tokenRefreshes.delete(key));
      tokenRefreshes.set(key, refresh);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooSlow = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), REFRESH_WAIT_MS);
    });
    return await Promise.race([refresh, tooSlow]).finally(() => clearTimeout(timer));
  } catch (error) {
    console.error(`[MCP Refresh] Failed to refresh token for ${serverName}:`, error);
    return null;
  }
}

async function refreshStoredToken(
  serverName: string,
  projectPath: string
): Promise<string | null> {
  try {
    // Read inside the single flight: an earlier one has saved its tokens by now.
    const config = await readClaudeConfig();
    const serverConfig = getMcpServerConfig(config, projectPath, serverName);

    if (!serverConfig?.url) {
      console.log(`[MCP Refresh] No URL for server ${serverName}`);
      return null;
    }

    const oauth = serverConfig._oauth as {
      accessToken?: string;
      refreshToken?: string;
      clientId?: string;
      expiresAt?: number;
    } | undefined;

    if (!oauth?.refreshToken || !oauth?.clientId) {
      console.log(`[MCP Refresh] No refresh token or clientId for ${serverName}`);
      return null;
    }

    // Another caller refreshed it after this one decided to.
    if (oauth.accessToken && oauth.expiresAt && !needsRefresh(oauth.expiresAt)) return oauth.accessToken;

    // Use CraftOAuth to refresh the token
    const craftOAuth = new CraftOAuth(
      { mcpBaseUrl: getMcpBaseUrl(serverConfig.url) },
      { onStatus: () => {}, onError: () => {} }
    );

    const tokens = await craftOAuth.refreshAccessToken(oauth.refreshToken, oauth.clientId);

    // Update ~/.claude.json with new tokens
    await saveTokensToClaudeJson(serverName, projectPath, tokens, oauth.clientId);

    console.log(`[MCP Refresh] Successfully refreshed token for ${serverName}`);
    return tokens.accessToken;
  } catch (error) {
    console.error(`[MCP Refresh] Failed to refresh token for ${serverName}:`, error);
    return null;
  }
}

/**
 * Ensure MCP servers have valid tokens, refreshing if needed
 * Call this before passing servers to the SDK
 * Returns the servers config with updated Authorization headers
 */
export async function ensureMcpTokensFresh(
  mcpServers: Record<string, any>,
  projectPath: string
): Promise<Record<string, any>> {
  const updatedServers = { ...mcpServers };

  for (const [serverName, serverConfig] of Object.entries(mcpServers)) {
    const oauth = serverConfig._oauth as {
      accessToken?: string;
      refreshToken?: string;
      clientId?: string;
      expiresAt?: number;
    } | undefined;

    // Skip servers without OAuth
    if (!oauth?.accessToken) continue;

    // Check if token needs refresh (within 5 min of expiry)
    if (needsRefresh(oauth.expiresAt)) {
      console.log(`[MCP] Token for ${serverName} expires soon, refreshing...`);
      const newToken = await refreshMcpToken(serverName, projectPath);

      if (newToken) {
        // Update the server config with the new token
        updatedServers[serverName] = {
          ...serverConfig,
          headers: {
            ...(serverConfig.headers || {}),
            Authorization: `Bearer ${newToken}`,
          },
          _oauth: {
            ...oauth,
            accessToken: newToken,
          },
        };
      }
    }
  }

  return updatedServers;
}

/**
 * Save OAuth tokens to ~/.claude.json atomically.
 * Uses a mutex to prevent race conditions when multiple concurrent
 * token refreshes try to update the config simultaneously.
 */
async function saveTokensToClaudeJson(
  serverName: string,
  projectPath: string,
  tokens: OAuthTokens,
  clientId?: string
): Promise<void> {
  await updateClaudeConfigAtomic((config) => {
    // Get existing server config to preserve existing headers and determine type
    const existingConfig = getMcpServerConfig(config, projectPath, serverName) || {};
    const serverUrl = existingConfig.url as string | undefined;

    // Determine transport type from URL (SDK expects explicit type for HTTP servers)
    const serverType = serverUrl?.endsWith('/sse') ? 'sse' : 'http';

    // Build headers with Authorization (preserve any existing headers)
    const existingHeaders = (existingConfig.headers as Record<string, string>) || {};
    const headers = {
      ...existingHeaders,
      Authorization: `Bearer ${tokens.accessToken}`,
    };

    return updateMcpServerConfig(config, projectPath, serverName, {
      // SDK-required fields
      type: serverType,
      headers,
      // Internal tracking (for token refresh, status checking)
      _oauth: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        clientId,
        expiresAt: tokens.expiresAt,
      },
    });
  });
}

export function cancelAllPendingOAuth(): void {
  for (const [state, pending] of pendingOAuthFlows) {
    clearTimeout(pending.timeoutId);
    pending.resolve({ success: false, error: 'Cancelled' });
  }
  pendingOAuthFlows.clear();
}

/**
 * Fetch OAuth metadata for MCP server if available
 * Returns metadata if server supports OAuth, undefined otherwise
 */
export async function fetchMcpOAuthMetadata(
  serverName: string,
  projectPath: string
): Promise<OAuthMetadata | undefined> {
  try {
    const config = await readClaudeConfig();
    const serverConfig = getMcpServerConfig(config, projectPath, serverName);

    if (!serverConfig?.url) {
      return undefined;
    }

    const baseUrl = getMcpBaseUrl(serverConfig.url);
    const metadata = await fetchOAuthMetadata(baseUrl);
    return metadata ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Get auth status for MCP server
 */
export async function getMcpAuthStatus(
  serverName: string,
  projectPath: string
): Promise<{ hasTokens: boolean; isExpired?: boolean }> {
  try {
    const config = await readClaudeConfig();
    const oauth = getMcpServerConfig(config, projectPath, serverName)?._oauth;

    if (!oauth?.accessToken) return { hasTokens: false };

    const isExpired = oauth.expiresAt ? Date.now() > oauth.expiresAt : false;
    return { hasTokens: true, isExpired };
  } catch {
    return { hasTokens: false };
  }
}
