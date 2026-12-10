import { assetRequestRoutes, publicAssetRequestRoutes } from "./assets/routes";
import { catalogRoutes, distributionRoutes } from "./distribution/routes";
import { authenticatedGameRoutes, publicGameRoutes } from "./games/routes";
import { privateGameSocialRoutes, publicGameSocialRoutes } from "./games/social-routes";
import { HttpError, json } from "./http";
import { authenticate, type IdentityConfig } from "./identity";
import type { NAccountEnv } from "./identity/naccount-config";
import { authRoutes } from "./identity/naccount-routes";
import { naccountIdentity } from "./identity/naccount-session";
import { inspectionRoutes } from "./inspections/routes";
import { loomRoutes } from "./loom/publish";
import { observeResponse } from "./operations/events";
import { gameReadiness, readiness } from "./operations/readiness";
import { scheduledWork } from "./operations/scheduled";
import { resourceRoutes } from "./resources/routes";
import type { DeploymentEnv } from "./scanner/deployment";
import { maybePurgePublicEdgeCache, type TrafficCacheEnv } from "./traffic/cache";
import { enforceTrafficGuard, RateLimitError, type TrafficLimitEnv } from "./traffic/rate-limit";
import type { UploadEnv } from "./uploads/records";
import { uploadRoutes } from "./uploads/routes";
import type { ReviewConfig } from "./versions/policy";
import { versionRoutes } from "./versions/routes";
import { webRoutes } from "./web/routes";

interface Env
  extends IdentityConfig,
    UploadEnv,
    ReviewConfig,
    NAccountEnv,
    DeploymentEnv,
    TrafficCacheEnv,
    TrafficLimitEnv {
  RELEASE_SHA?: string;
  RELEASE_VERSION?: string;
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const id = crypto.randomUUID();
    const start = performance.now();
    let response: Response;
    try {
      response = await route(request, env, ctx);
      await maybePurgePublicEdgeCache(request, response, ctx);
    } catch (error) {
      // 不记录 JWT、SQL 参数或驱动错误；只返回可安全重试的统一失败状态。
      if (error instanceof RateLimitError) {
        response = json({ error: error.code }, error.status);
        response.headers.set("Retry-After", String(error.retryAfter));
      } else {
        response =
          error instanceof HttpError
            ? json({ error: error.code }, error.status)
            : json({ error: "SERVICE_UNAVAILABLE" }, 503);
      }
    }
    return observeResponse(request, response, id, start);
  },
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await scheduledWork(env);
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx?: ExecutionContext) {
  await enforceTrafficGuard(request, env);
  const auth = await authRoutes(request, env);
  if (auth) return auth;
  const web = await webRoutes(request);
  if (web) return web;
  const path = new URL(request.url).pathname;
  if (request.method === "GET" && path === "/healthz")
    return json({
      service: "assetlibrary",
      status: "alive",
      ...(env.RELEASE_SHA ? { sourceSha: env.RELEASE_SHA, version: env.RELEASE_VERSION } : {}),
    });
  if (request.method === "GET" && path === "/readyz") return readiness(env);
  if (request.method === "GET" && path === "/readyz/games") return gameReadiness(env);
  const catalog = await catalogRoutes(request, env, ctx);
  if (catalog) return catalog;
  const publicRequests = await publicAssetRequestRoutes(request, env, ctx);
  if (publicRequests) return publicRequests;
  const publicGames = await publicGameRoutes(request, env, ctx);
  if (publicGames) return publicGames;
  const publicGameSocial = await publicGameSocialRoutes(request, env.DB);
  if (publicGameSocial) return publicGameSocial;
  const principal = env.NACCOUNT_ISSUER
    ? await naccountIdentity(request, env)
    : await authenticate(request, env);
  if (request.method === "GET" && path === "/v1/me") return json({ principal });
  const privateGameSocial = await privateGameSocialRoutes(request, env.DB, principal);
  if (privateGameSocial) return privateGameSocial;
  const gameResponse = await authenticatedGameRoutes(request, env, principal);
  if (gameResponse) return gameResponse;
  const loomResponse = await loomRoutes(request, env, principal);
  if (loomResponse) return loomResponse;
  const assetRequests = await assetRequestRoutes(request, env, principal);
  if (assetRequests) return assetRequests;
  const distribution = await distributionRoutes(request, env, principal);
  if (distribution) return distribution;
  const versionResponse = await versionRoutes(request, env, principal);
  if (versionResponse) return versionResponse;
  const inspectionResponse = await inspectionRoutes(request, env, principal);
  if (inspectionResponse) return inspectionResponse;
  const uploadResponse = await uploadRoutes(request, env, principal);
  if (uploadResponse) return uploadResponse;
  return resourceRoutes(request, env, principal);
}
