import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_TOTAL_BYTES = 1_073_741_824; // 1 GiB
const MAX_BLOB_BYTES = 33_554_432; // 32 MiB
const MAX_PRELOAD_BYTES = 26_214_400; // 25 MiB
const MAX_FILE_COUNT = 512;
const MIN_DURATION_MS = 10_000;
const MAX_DURATION_MS = 15_000;

export function inspectMp4BufferDurationMs(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    throw new Error("INVALID_MP4_BUFFER");
  }
  const bytes = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (bytes.length < 32) throw new Error("INVALID_CLIP_MP4: too small");

  function readBox(offset, end) {
    if (offset + 8 > end) throw new Error("INVALID_CLIP_MP4: truncated header");
    const size32 = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    let headerLen = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (offset + 16 > end) throw new Error("INVALID_CLIP_MP4: truncated largesize");
      boxSize = Number(bytes.readBigUInt64BE(offset + 8));
      headerLen = 16;
    } else if (size32 === 0) {
      boxSize = end - offset;
    }
    if (boxSize < headerLen || offset + boxSize > end) {
      throw new Error("INVALID_CLIP_MP4: invalid box bounds");
    }
    return { headerLen, type, boxSize };
  }

  let offset = 0;
  let seenFtyp = false;
  let topCount = 0;
  while (offset < bytes.length) {
    if (++topCount > 64) throw new Error("INVALID_CLIP_MP4: too many boxes");
    const box = readBox(offset, bytes.length);
    if (offset === 0) {
      if (box.type !== "ftyp" || box.boxSize < 16) {
        throw new Error("INVALID_CLIP_MP4: missing leading ftyp");
      }
      seenFtyp = true;
    }
    if (box.type === "moov") {
      if (!seenFtyp) throw new Error("INVALID_CLIP_MP4: moov before ftyp");
      let childOff = offset + box.headerLen;
      const moovEnd = offset + box.boxSize;
      let children = 0;
      while (childOff < moovEnd) {
        if (++children > 64) throw new Error("INVALID_CLIP_MP4: too many moov children");
        const child = readBox(childOff, moovEnd);
        if (child.type === "mvhd") {
          const payloadOff = childOff + child.headerLen;
          const payloadLen = child.boxSize - child.headerLen;
          if (payloadLen < 20) throw new Error("INVALID_CLIP_MP4: truncated mvhd");
          const ver = bytes[payloadOff];
          let timescale = 0;
          let duration = 0;
          if (ver === 0) {
            timescale = bytes.readUInt32BE(payloadOff + 12);
            duration = bytes.readUInt32BE(payloadOff + 16);
          } else if (ver === 1) {
            if (payloadLen < 32) throw new Error("INVALID_CLIP_MP4: truncated mvhd v1");
            timescale = bytes.readUInt32BE(payloadOff + 20);
            duration = Number(bytes.readBigUInt64BE(payloadOff + 24));
          } else {
            throw new Error("INVALID_CLIP_MP4: unsupported mvhd version");
          }
          if (timescale <= 0 || duration <= 0) throw new Error("INVALID_CLIP_MP4: zero duration");
          const ms = Math.round((duration * 1000) / timescale);
          if (ms < MIN_DURATION_MS || ms > MAX_DURATION_MS) {
            throw new Error(`CLIP_DURATION_OUT_OF_RANGE: ${ms}ms (expected 10000..15000ms)`);
          }
          return ms;
        }
        childOff += child.boxSize;
      }
      throw new Error("INVALID_CLIP_MP4: missing mvhd");
    }
    offset += box.boxSize;
  }
  throw new Error("INVALID_CLIP_MP4: missing moov");
}

async function collectFiles(rootDir, relPrefix = "") {
  const entries = (await readdir(path.join(rootDir, relPrefix), { withFileTypes: true })).sort(
    (a, b) => a.name.localeCompare(b.name),
  );
  const collected = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (relPath === "trove.game.json") continue;
    if (entry.isSymbolicLink()) throw new Error(`SYMLINK_NOT_ALLOWED: ${relPath}`);
    if (entry.isDirectory()) {
      collected.push(...(await collectFiles(rootDir, relPath)));
    } else if (entry.isFile()) {
      collected.push(relPath);
    }
  }
  return collected;
}

export async function packGameDirectory(sourceDir, outDir) {
  const resolvedSource = path.resolve(sourceDir);
  const manifestRaw = await readFile(path.join(resolvedSource, "trove.game.json"), "utf8");
  const manifest = JSON.parse(manifestRaw);
  if (manifest.schemaVersion !== 1) throw new Error("UNSUPPORTED_GAME_SCHEMA_VERSION");
  if (
    !Array.isArray(manifest.climaxSlices) ||
    manifest.climaxSlices.length < 1 ||
    manifest.climaxSlices.length > 3
  ) {
    throw new Error("CLIMAX_SLICES_REQUIRED: expected 1..3 climaxSlices");
  }

  const relPaths = await collectFiles(resolvedSource);
  if (relPaths.length < 1 || relPaths.length > MAX_FILE_COUNT) {
    throw new Error(`INVALID_FILE_COUNT: ${relPaths.length}`);
  }

  const files = [];
  const fileByPath = new Map();
  let totalBytes = 0;

  for (const relPath of relPaths) {
    const absPath = path.join(resolvedSource, relPath);
    const info = await stat(absPath);
    if (info.size < 1 || info.size > MAX_BLOB_BYTES) {
      throw new Error(`FILE_SIZE_OUT_OF_RANGE: ${relPath} (${info.size})`);
    }
    totalBytes += info.size;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(`GAME_TOTAL_SIZE_EXCEEDED: ${totalBytes}`);
    }
    const bytes = await readFile(absPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let durationMs = null;
    if (relPath.toLowerCase().endsWith(".mp4")) {
      durationMs = inspectMp4BufferDurationMs(bytes);
    }
    const entry = { path: relPath, sha256, size: info.size, durationMs, absPath };
    files.push(entry);
    fileByPath.set(relPath, entry);
  }

  const mustExist = (p) => {
    const item = fileByPath.get(p);
    if (!item) throw new Error(`MISSING_REFERENCED_FILE: ${p}`);
    return item;
  };

  mustExist(manifest.entry);
  for (const boot of manifest.bootFiles ?? []) mustExist(boot);
  if (manifest.overviewClip) {
    const oc = mustExist(manifest.overviewClip.clipPath);
    if (!oc.durationMs || Math.abs(oc.durationMs - manifest.overviewClip.durationMs) > 1000) {
      throw new Error(`OVERVIEW_CLIP_DURATION_MISMATCH: ${manifest.overviewClip.clipPath}`);
    }
  }

  const sliceSummaries = [];
  for (const slice of manifest.climaxSlices) {
    const clip = mustExist(slice.clipPath);
    if (!clip.durationMs || Math.abs(clip.durationMs - slice.durationMs) > 1000) {
      throw new Error(`SLICE_CLIP_DURATION_MISMATCH: ${slice.clipPath}`);
    }
    mustExist(slice.presetPath);
    const firstJump = new Set([
      manifest.entry,
      ...(manifest.bootFiles ?? []),
      slice.presetPath,
      ...(slice.preloadFiles ?? []),
    ]);
    let preloadBytes = 0;
    for (const p of firstJump) preloadBytes += mustExist(p).size;
    if (preloadBytes > MAX_PRELOAD_BYTES) {
      throw new Error(`SLICE_PRELOAD_BUDGET_EXCEEDED: ${slice.id} (${preloadBytes} bytes)`);
    }
    sliceSummaries.push({ id: slice.id, preloadBytes, clipDurationMs: clip.durationMs });
  }

  const bundleDescriptor = {
    format: "trove-game-bundle-v1",
    packedAt: new Date().toISOString(),
    totalBytes,
    uniqueBlobCount: new Set(files.map((f) => f.sha256)).size,
    sliceSummaries,
    manifest,
    files: files.map(({ path: p, sha256, size, durationMs }) => ({
      path: p,
      sha256,
      size,
      ...(durationMs ? { durationMs } : {}),
    })),
  };

  if (outDir) {
    const resolvedOut = path.resolve(outDir);
    const blobsDir = path.join(resolvedOut, "blobs");
    await mkdir(blobsDir, { recursive: true });
    const writtenBlobs = new Set();
    for (const f of files) {
      if (writtenBlobs.has(f.sha256)) continue;
      await copyFile(f.absPath, path.join(blobsDir, f.sha256));
      writtenBlobs.add(f.sha256);
    }
    await writeFile(
      path.join(resolvedOut, "game-bundle.json"),
      `${JSON.stringify(bundleDescriptor, null, 2)}\n`,
      "utf8",
    );
  }
  return bundleDescriptor;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const srcIdx = args.indexOf("--source");
  const outIdx = args.indexOf("--out");
  const sourceDir = srcIdx >= 0 ? args[srcIdx + 1] : args[0];
  const outDir = outIdx >= 0 ? args[outIdx + 1] : args[1];
  if (!sourceDir || !outDir) {
    console.error("Usage: node scripts/pack-game.mjs --source <gameDir> --out <bundleOutDir>");
    process.exit(1);
  }
  const summary = await packGameDirectory(sourceDir, outDir);
  console.log(
    JSON.stringify({
      slug: summary.manifest.slug,
      totalBytes: summary.totalBytes,
      uniqueBlobCount: summary.uniqueBlobCount,
      slices: summary.sliceSummaries,
      outDir: path.resolve(outDir),
    }),
  );
}
