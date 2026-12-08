import type { LoomPackageMetadata } from "../loom/metadata";
import { uuid } from "../page";
import type { PublicationRow } from "../publications/records";

const digest = /^[0-9a-f]{64}$/;
const officialId = /^neuro\.official\/[a-z0-9][a-z0-9._-]{0,99}$/;
const maxReleases = 128;
type Release = { resourceId: string; qualifiedId: string; sha256: string };
const releaseKey = (release: Release) =>
  `${release.resourceId}:${release.qualifiedId}:${release.sha256}`;

function isRelease(value: unknown): value is Release {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return false;
  const { resourceId, qualifiedId, sha256 } = value as Partial<Release>;
  return (
    typeof resourceId === "string" &&
    uuid.test(resourceId) &&
    typeof qualifiedId === "string" &&
    officialId.test(qualifiedId) &&
    typeof sha256 === "string" &&
    digest.test(sha256)
  );
}

/** Approved release identities come from the reviewed Worker source, never from ZIP metadata. */
export function officialLoomArtReleases(releases: unknown): ReadonlySet<string> {
  if (!Array.isArray(releases) || releases.length > maxReleases || !releases.every(isRelease)) {
    return new Set();
  }
  const keys = new Set(releases.map(releaseKey));
  return keys.size === releases.length ? keys : new Set();
}

// Release-owner-approved resource IDs and digests of the verified production ZIPs.
export const approvedLoomArts = officialLoomArtReleases([
  {
    resourceId: "9995f858-b03b-4d62-a6ed-ff725b53e7c1",
    qualifiedId: "neuro.official/custom-stock-monitor",
    sha256: "9f0abfc2000e63e99054854f127ca9467237426100ef445dc1c71cdfe3c67a5f",
  },
  {
    resourceId: "d1de3975-b3fc-459a-b1e2-4e13f986d332",
    qualifiedId: "neuro.official/custom-image-search",
    sha256: "5ffedb8a99e58fccb36539edea00c31cd753952df5a06b0146e765083a52f4a0",
  },
  {
    resourceId: "ba142c20-7882-4504-9b0c-93011251576b",
    qualifiedId: "neuro.official/custom-1770146354922",
    sha256: "1063ffc4c754d04cb6187d29f21ce2d7f090e533d1ebf9838d150b07537ae966",
  },
  {
    resourceId: "5f7bb9b7-4dde-4bb8-b18f-5a4eaf84718c",
    qualifiedId: "neuro.official/custom-1770131241684",
    sha256: "8e2f56efcdbb25010669a032ad3755ca70f4ddf2672e5b3a09550bc89f44b694",
  },
  {
    resourceId: "f1bcf560-dec7-403e-bed6-6c726f31f943",
    qualifiedId: "neuro.official/custom-remove-bg-cloud",
    sha256: "489285417f7909568f326c819a3e9b9e6b0e38823caeb45d1a2d92779fe2dc8e",
  },
  {
    resourceId: "15cf99d2-331c-430c-910b-074f70d371d8",
    qualifiedId: "neuro.official/image-ab-compare",
    sha256: "ca012f2316f1443dff2157d0b80c5eb39ee70b93b8d6f74a3797c8da71d0bc1c",
  },
] satisfies Release[]);

export function isOfficialLoomArt(
  approvals: ReadonlySet<string>,
  row: Pick<PublicationRow, "kind" | "resource_id" | "sha256">,
  metadata: LoomPackageMetadata | null,
): boolean {
  return (
    row.kind === "art" &&
    metadata?.publisherId === "neuro.official" &&
    metadata.signed &&
    metadata.qualifiedId === `neuro.official/${metadata.packageId}` &&
    approvals.has(
      releaseKey({
        resourceId: row.resource_id,
        qualifiedId: metadata.qualifiedId,
        sha256: row.sha256,
      }),
    )
  );
}
