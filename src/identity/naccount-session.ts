import { HttpError } from "../http";
import {
  cookie,
  type NAccountEnv,
  naccountConfig,
  sameOrigin,
  sessionCookie,
} from "./naccount-config";
import { validateNAccountToken } from "./naccount-provider";
import { authContext, hash, sessionHash, unseal } from "./session-store";

export interface Session {
  session_hash: string;
  principal: string;
  access_token: string;
  csrf_hash: string;
  expires_at: number;
}
export async function sessionRecord(request: Request, env: NAccountEnv) {
  naccountConfig(env);
  const value = cookie(request, sessionCookie);
  if (!value) throw new HttpError(401, "UNAUTHENTICATED");
  const row = await env.DB.prepare(
    "SELECT * FROM auth_sessions WHERE session_hash = ? AND expires_at > ?",
  )
    .bind(await sessionHash(env, value), Date.now())
    .first<Session>();
  if (!row) throw new HttpError(401, "UNAUTHENTICATED");
  return row;
}
export async function csrfCheck(request: Request, env: NAccountEnv, session: Session) {
  if (!["GET", "HEAD"].includes(request.method)) sameOrigin(request, env);
  const value = request.headers.get("X-AssetLibrary-CSRF") ?? "";
  if (!/^[0-9a-f]{64}$/.test(value) || (await hash(value)) !== session.csrf_hash)
    throw new HttpError(403, "AUTH_CSRF_REJECTED");
}
function trovePlayerRoute(request: Request) {
  const path = new URL(request.url).pathname;
  if (request.method === "GET")
    return (
      path === "/v1/me" ||
      path === "/v1/me/game-social" ||
      path === "/v1/me/game-creator" ||
      /^\/v1\/me\/games\/[0-9a-f-]{36}\/(?:social|saves(?:\/[^/]+)?)$/.test(path)
    );
  return (
    request.method === "PUT" &&
    (path === "/v1/me/game-creator" ||
      /^\/v1\/me\/games\/[0-9a-f-]{36}\/(?:social\/(?:like|bookmark|follow)|saves\/[^/]+)$/.test(
        path,
      ))
  );
}

export async function naccountIdentity(request: Request, env: NAccountEnv, bindPage = true) {
  // 原生客户端按已验签的 azp 区分产品；Trove 播放端没有发布、审核或资源权限。
  const authorization = request.headers.get("Authorization");
  if (authorization !== null) {
    if (request.headers.has("Cookie") || !authorization.startsWith("Bearer "))
      throw new HttpError(401, "UNAUTHENTICATED");
    const loom = env.NACCOUNT_NATIVE_CLIENT_ID;
    const trove = env.NACCOUNT_TROVE_CLIENT_ID;
    const clients = [loom, trove].filter((id): id is string => !!id);
    if (
      clients.some((id) => !/^[A-Za-z0-9_-]{1,128}$/.test(id) || id === env.NACCOUNT_CLIENT_ID) ||
      (trove && trove === loom)
    )
      throw new HttpError(503, "IDENTITY_NOT_CONFIGURED");
    const permitted = trovePlayerRoute(request) ? clients : loom ? [loom] : [];
    if (!permitted.length) throw new HttpError(401, "NATIVE_CLIENT_NOT_CONFIGURED");
    return (await validateNAccountToken(env, authorization.slice(7), permitted)).principal;
  }
  const { clientId } = naccountConfig(env);
  const session = await sessionRecord(request, env);
  if (bindPage) await csrfCheck(request, env, session);
  try {
    const token = await unseal(
      env,
      session.access_token,
      authContext(env, `session:${session.session_hash}`),
    );
    const identity = await validateNAccountToken(env, token, clientId, session.principal);
    return identity.principal;
  } catch (error) {
    if (error instanceof HttpError && error.status === 401)
      await env.DB.prepare("DELETE FROM auth_sessions WHERE session_hash = ?")
        .bind(session.session_hash)
        .run();
    throw error;
  }
}
