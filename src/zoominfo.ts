/**
 * ZoomInfo MCP client — headless, for an always-on server.
 *
 * Auth (in priority order):
 *  1. Service account Client Credentials: ZOOMINFO_CLIENT_ID + ZOOMINFO_CLIENT_SECRET
 *     (register an "MCP App" at developer.zoominfo.com or ZoomInfo app > API/MCP tab).
 *     The app authenticates once as itself — no browser, no per-user sign-in.
 *  2. ZOOMINFO_BEARER_TOKEN override (DevPortal "Generate Bearer Token") — short-lived,
 *     for same-day prototyping only.
 *
 * No personal Cursor-account session, no mcp-remote bridge, no ~/.mcp-auth cache.
 * Failures throw ZoomInfoAuthError / ZoomInfoUnavailableError immediately (fail fast,
 * never retry-loop). One 401 triggers exactly one token refresh + one retry.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export class ZoomInfoAuthError extends Error {}
export class ZoomInfoUnavailableError extends Error {}

export type McpToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const MCP_URL = process.env.ZOOMINFO_MCP_URL ?? "https://mcp.zoominfo.com/mcp";
const TOKEN_URL =
  process.env.ZOOMINFO_TOKEN_URL ?? "https://okta-login.zoominfo.com/oauth2/default/v1/token";
// client-credentials: no openid/profile/email (ZoomInfo rejects OIDC scopes on this grant).
// Scope grants vary by MCP App, so on invalid_scope we step down this list automatically
// instead of failing — the first scope ZoomInfo accepts wins and is remembered.
const SCOPE_CANDIDATES = [
  (process.env.ZOOMINFO_SCOPE ?? "").trim(),
  "zi_api zi_mcp api:data:mcp",
  "zi_mcp api:data:mcp",
  "zi_mcp",
  "",
].filter((s, i, a) => a.indexOf(s) === i);
let acceptedScope: string | null = null;

type TokenCache = { accessToken: string; expiresAtMs: number };

export class ZoomInfoMcp {
  private token: TokenCache | null = null;
  private client: Client | null = null;
  private clientToken: string | null = null;
  private toolsCache: McpToolDef[] | null = null;

  configured(): boolean {
    return Boolean(
      (process.env.ZOOMINFO_BEARER_TOKEN ?? "").trim() ||
        ((process.env.ZOOMINFO_CLIENT_ID ?? "").trim() &&
          (process.env.ZOOMINFO_CLIENT_SECRET ?? "").trim()),
    );
  }

  private async getToken(forceRefresh = false): Promise<string> {
    const bearer = (process.env.ZOOMINFO_BEARER_TOKEN ?? "").trim();
    if (bearer) return bearer;

    if (!forceRefresh && this.token && Date.now() < this.token.expiresAtMs - 60_000) {
      return this.token.accessToken;
    }

    const clientId = (process.env.ZOOMINFO_CLIENT_ID ?? "").trim();
    const clientSecret = (process.env.ZOOMINFO_CLIENT_SECRET ?? "").trim();
    if (!clientId || !clientSecret) {
      throw new ZoomInfoAuthError(
        "ZoomInfo not configured: set ZOOMINFO_CLIENT_ID + ZOOMINFO_CLIENT_SECRET (service account) or ZOOMINFO_BEARER_TOKEN.",
      );
    }

    const scopesToTry = acceptedScope !== null ? [acceptedScope] : SCOPE_CANDIDATES;
    let res: Response | null = null;
    let lastScopeError = "";
    for (const scope of scopesToTry) {
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        ...(scope ? { scope } : {}),
      });
      let attempt: Response;
      try {
        attempt = await fetch(TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body,
          signal: AbortSignal.timeout(20_000),
        });
      } catch (e) {
        throw new ZoomInfoUnavailableError(
          `ZoomInfo token endpoint unreachable: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      if (attempt.ok) {
        acceptedScope = scope;
        res = attempt;
        break;
      }
      const text = await attempt.text().catch(() => "");
      if (/invalid_scope/i.test(text)) {
        lastScopeError = text.slice(0, 200);
        continue; // try the next narrower scope
      }
      throw new ZoomInfoAuthError(
        `ZoomInfo client_credentials failed (HTTP ${attempt.status}). Check the MCP App client ID/secret and that a ZoomInfo admin assigned DevPortal/API access. ${text.slice(0, 200)}`,
      );
    }
    if (!res) {
      throw new ZoomInfoAuthError(
        `ZoomInfo rejected every scope tried (${scopesToTry.map((s) => s || "(none)").join(" | ")}). Check the MCP App's granted scopes. ${lastScopeError}`,
      );
    }

    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) {
      throw new ZoomInfoAuthError("ZoomInfo token response had no access_token.");
    }
    this.token = {
      accessToken: json.access_token,
      expiresAtMs: Date.now() + (json.expires_in ?? 3600) * 1000,
    };
    return this.token.accessToken;
  }

  private async getClient(forceRefresh = false): Promise<Client> {
    const token = await this.getToken(forceRefresh);
    if (this.client && this.clientToken === token && !forceRefresh) return this.client;

    if (this.client) {
      await this.client.close().catch(() => undefined);
      this.client = null;
    }

    const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "scout-v2", version: "2.0.0" });
    try {
      await client.connect(transport);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/401|unauthor/i.test(msg)) {
        throw new ZoomInfoAuthError(`ZoomInfo MCP rejected the token (401): ${msg.slice(0, 200)}`);
      }
      throw new ZoomInfoUnavailableError(`ZoomInfo MCP connect failed: ${msg.slice(0, 300)}`);
    }
    this.client = client;
    this.clientToken = token;
    this.toolsCache = null;
    return client;
  }

  async listTools(): Promise<McpToolDef[]> {
    if (this.toolsCache) return this.toolsCache;
    const client = await this.getClient();
    try {
      const r = await client.listTools();
      this.toolsCache = r.tools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<
          string,
          unknown
        >,
      }));
      return this.toolsCache;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/401|unauthor/i.test(msg)) {
        const fresh = await this.getClient(true);
        const r = await fresh.listTools();
        this.toolsCache = r.tools.map((t) => ({
          name: t.name,
          description: t.description ?? "",
          inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<
            string,
            unknown
          >,
        }));
        return this.toolsCache;
      }
      throw new ZoomInfoUnavailableError(`ZoomInfo tools/list failed: ${msg.slice(0, 300)}`);
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const client = await this.getClient();
    try {
      const r = await client.callTool({ name, arguments: args });
      return JSON.stringify(r).slice(0, 60_000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/401|unauthor/i.test(msg)) {
        const fresh = await this.getClient(true);
        const r = await fresh.callTool({ name, arguments: args });
        return JSON.stringify(r).slice(0, 60_000);
      }
      throw new ZoomInfoUnavailableError(`ZoomInfo tool ${name} failed: ${msg.slice(0, 300)}`);
    }
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    if (!this.configured()) {
      return { ok: false, detail: "ZoomInfo credentials not set" };
    }
    try {
      const tools = await this.listTools();
      return { ok: true, detail: `${tools.length} ZoomInfo MCP tools available` };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }
}
