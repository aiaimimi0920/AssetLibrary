import { ContentRejected } from "../inspections/png";
import { entryBytes, parseLoomZip } from "./zip";

export interface LoomPackageMetadata {
  packageId: string;
  qualifiedId: string;
  name: string;
  version: string;
  description: string;
  publisherId: string;
  publisherName: string;
  framework: string | null;
  transport: string | null;
  tools: string[];
  signed: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, max);
}

function validHttpsEntryUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length < 10 || raw.length > 512) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" && !!parsed.hostname && !parsed.username && !parsed.password
    );
  } catch {
    return false;
  }
}

function extractMetadata(
  kind: "art" | "capability" | "mcp",
  manifests: Map<string, Record<string, unknown>>,
  hasSignatureFile: boolean,
): LoomPackageMetadata {
  if (kind === "art") {
    const body = manifests.get("manifest.json") ?? {};
    const runtime = manifests.get("art.runtime.json") ?? {};
    const metadata = asRecord(body.metadata);
    const security = asRecord(metadata?.packageSecurity);
    const publisher = asRecord(security?.publisher) ?? asRecord(body.publisher);
    const artMeta = asRecord(metadata?.art);
    const execution = asRecord(body.execution);
    const packageId = cleanText(body.id, 100);
    const publisherId = cleanText(publisher?.id, 100);
    const publisherName = cleanText(publisher?.name, 120);
    const declaredQualified = cleanText(artMeta?.qualifiedId, 200);
    const qualifiedId =
      declaredQualified || (publisherId && packageId ? `${publisherId}/${packageId}` : packageId);
    const execType = cleanText(execution?.type, 40);
    const framework =
      execType === "framework_art"
        ? cleanText(execution?.framework ?? runtime.framework, 40) || null
        : execType === "http"
          ? "cloud_api"
          : execType || null;
    return {
      packageId,
      qualifiedId,
      name: cleanText(body.name, 200),
      version: cleanText(security?.version ?? body.version, 64),
      description: cleanText(body.description, 500),
      publisherId,
      publisherName,
      framework,
      transport: null,
      tools: [],
      signed: hasSignatureFile || Boolean(security?.signature),
    };
  }
  if (kind === "mcp") {
    const body = manifests.get("mcp.server.json") ?? {};
    const publisher = asRecord(body.publisher);
    const security = asRecord(body.packageSecurity);
    const packageId = cleanText(body.id, 100);
    const publisherId = cleanText(publisher?.id, 100);
    const tools = Array.isArray(body.tools)
      ? body.tools
          .filter((item): item is string => typeof item === "string")
          .slice(0, 32)
          .map((item) => cleanText(item, 80))
          .filter(Boolean)
      : [];
    return {
      packageId,
      qualifiedId: publisherId && packageId ? `${publisherId}/${packageId}` : packageId,
      name: cleanText(body.name, 200),
      version: cleanText(body.version, 64),
      description: cleanText(body.description, 500),
      publisherId,
      publisherName: cleanText(publisher?.name, 120),
      framework: null,
      transport: cleanText(body.transport, 32) || null,
      tools,
      signed: hasSignatureFile || Boolean(security?.signature),
    };
  }
  const body = manifests.get("capability.manifest.json") ?? {};
  const publisher = asRecord(body.publisher);
  const packageId = cleanText(body.id, 100);
  const publisherId = cleanText(publisher?.id, 100);
  return {
    packageId,
    qualifiedId: publisherId && packageId ? `${publisherId}/${packageId}` : packageId,
    name: cleanText(body.name, 200),
    version: cleanText(body.version, 64),
    description: cleanText(body.description, 500),
    publisherId,
    publisherName: cleanText(publisher?.name, 120),
    framework: null,
    transport: null,
    tools: [],
    signed: hasSignatureFile || Boolean(body.signature),
  };
}

/** 仅核验原生 ZIP 的有界容器及类型标记；宿主验签、权限和运行兼容性仍由 Loom 决定。 */
export async function inspectLoomPackage(bytes: Uint8Array, kind: "art" | "capability" | "mcp") {
  const entries = parseLoomZip(bytes, kind);
  const files = [];
  const manifests = new Map<string, Record<string, unknown>>();
  let totalUnpackedBytes = 0;
  for (const entry of entries) {
    const data = await entryBytes(entry);
    const digest = await crypto.subtle.digest("SHA-256", data);
    const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    // 不从清单授予任何信任或权限，也不把语义解析后的 JSON 回写进原包。
    if (
      ["manifest.json", "capability.manifest.json", "art.runtime.json", "mcp.server.json"].includes(
        entry.path,
      )
    ) {
      try {
        if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) throw new Error();
        const body = asRecord(
          JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data)),
        );
        if (!body) throw new Error();
        if (entry.path === "capability.manifest.json" && body.kind !== "capability")
          throw new Error();
        const execution = asRecord(body.execution);
        if (
          entry.path === "manifest.json" &&
          !["framework_art", "workflow", "mcp", "http", "cloud_api"].includes(
            String(execution?.type ?? ""),
          )
        )
          throw new Error();
        if (entry.path === "mcp.server.json") {
          const publisher = asRecord(body.publisher);
          const mcpEntry = asRecord(body.entry);
          const validTransport =
            (body.transport === "stdio" &&
              typeof mcpEntry?.command === "string" &&
              entries.some((item) => item.path === mcpEntry.command)) ||
            (body.transport === "streamable-http" && validHttpsEntryUrl(mcpEntry?.url));
          if (
            body.schemaVersion !== 1 ||
            !validTransport ||
            typeof body.id !== "string" ||
            !body.id ||
            typeof body.version !== "string" ||
            !body.version ||
            typeof publisher?.id !== "string" ||
            !publisher.id
          )
            throw new Error();
        }
        manifests.set(entry.path, body);
      } catch {
        throw new ContentRejected("PACKAGE_MANIFEST_INVALID");
      }
    }
    files.push({ path: entry.path, size: data.byteLength, sha256 });
    totalUnpackedBytes += data.byteLength;
  }
  const hasSignatureFile = entries.some(
    (entry) => entry.path === "signature.json" || entry.path === "signature.ed25519",
  );
  return {
    format: "zip",
    schema: "loom-native-zip-v1",
    kind,
    fileCount: files.length,
    totalUnpackedBytes,
    files,
    loomPackage: extractMetadata(kind, manifests, hasSignatureFile),
  };
}
