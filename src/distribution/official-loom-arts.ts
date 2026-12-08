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

// Fill with only release-owner-approved public resource IDs and digests of the verified ZIPs.
export const approvedLoomArts = officialLoomArtReleases([] satisfies Release[]);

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
