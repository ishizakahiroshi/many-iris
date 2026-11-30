// OAuth sign-in for MCP clients that cannot send a writer key (ChatGPT, Claude).
//
// The library (@cloudflare/workers-oauth-provider) owns discovery, client
// registration (CIMD and DCR), the token endpoint, PKCE and token storage. This
// file owns /authorize: the person must be signed in through Cloudflare Access
// as a board owner, and then approves the client on a consent page. The grant
// carries the writer name and a private confirmation namespace unique to this consent.
import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { accessUser, type AccessResult } from "./access";
import { consentPage, isRole } from "./consent-page";
import { validActor } from "./rules";

/** The one scope: write to and read the board through /board/mcp. */
export const SCOPE = "board";

export interface AuthorizeEnv {
  OAUTH_PROVIDER: OAuthHelpers;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  BOARD_OWNERS?: string;
}

const CHATGPT_DOMAINS = ["chatgpt.com", "openai.com"];

/**
 * The actor the board records for writes made with this client's tokens. A
 * client whose metadata document is served from ChatGPT's domains is
 * "chatgpt"; any other client is "oauth-" plus its verified domain label, or
 * its self-asserted name for a registered client. The "oauth-" prefix keeps
 * those apart from the writer-key actors.
 */
export function actorFor(details: Pick<ConsentDescription, "clientDomain" | "clientName">): string {
  const domain = details.clientDomain?.toLowerCase();
  if (domain && CHATGPT_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return "chatgpt";
  const source = domain ? domain.replace(/^www\./, "").split(".")[0] : details.clientName.toLowerCase();
  const label = source.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 26);
  const actor = label ? `oauth-${label}` : "oauth-app";
  return validActor(actor) ? actor : "oauth-app";
}

function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    },
  });
}

function accessRefusal(result: Exclude<AccessResult, { ok: true }>): Response {
  switch (result.reason) {
    case "unavailable":
      return plain(503, "Sign-in is not set up");
    case "missing":
      return plain(401, "Sign in through Cloudflare Access");
    default:
      return plain(403, "This account may not approve apps for the board");
  }
}

/** The consent page's own policy: no scripts, and the form posts only here and to the client's redirect. */
function consentHeaders(base: Headers, redirectUri: string): Headers {
  const headers = new Headers(base);
  let target = "";
  try {
    target = new URL(redirectUri).origin;
  } catch {
    target = "";
  }
  const formAction = target && target !== "null" ? `'self' ${target}` : "'self'";
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "no-referrer");
  headers.set(
    "content-security-policy",
    `default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action ${formAction}`,
  );
  return headers;
}

function redirect(location: string, headers: Headers = new Headers()): Response {
  const out = new Headers(headers);
  out.set("location", location);
  out.set("cache-control", "no-store");
  return new Response(null, { status: 302, headers: out });
}

/** GET shows the consent page; POST approves or declines it. Both need a board owner signed in through Access. */
export async function authorize(request: Request, env: AuthorizeEnv): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return plain(405, "Use GET or POST");
  const who = await accessUser(request, env);
  if (!who.ok) return accessRefusal(who);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return new Response(consentPage(details, consent.handle, actorFor(details)), {
        status: 200,
        headers: consentHeaders(consent.headers, details.redirectUri),
      });
    }
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > 4096) return plain(413, "Request body is too large");
    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    // The page cannot be approved without a role; a request that still comes
    // without one is refused before the consent is used, so it can be resent.
    const role = form.get("role");
    if (!isRole(role)) return plain(400, "Choose the connection's role before approving");
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const details = await oauth.describeConsent(approved.request);
    // Only this owner's explicit consent can select the worker role. Client
    // names and request parameters cannot assign a handoff identity (the page
    // may suggest a role from the verified domain; the owner's choice decides).
    const restricted = role === "dots";
    // Claude Duet keeps the whole board (it also watches the board for the
    // owner) and takes work handed to "duet".
    const actor = restricted ? "dots" : role === "duet" ? "duet" : actorFor(details);
    const ownerId = encodeURIComponent(who.email);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      // Reconnecting one role replaces its previous grant for this client
      // without revoking the owner's other connection to the same resource.
      // The Duet role shares the ordinary connection's place: Claude and
      // Claude Duet use one connection, so reconnecting it as Duet replaces
      // the ordinary grant instead of leaving that one behind.
      userId: restricted ? "dots@" + ownerId : ownerId,
      metadata: { actor },
      scope: [SCOPE],
      props: { actor, confirmationSource: "grant:" + crypto.randomUUID(), policy: restricted ? "restricted" : "trusted" },
    });
    return redirect(redirectTo, approved.headers);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo);
    if (error instanceof AuthorizationError) return plain(400, error.description);
    if (error instanceof CimdFetchError) return plain(400, "This app could not be verified");
    throw error;
  }
}
