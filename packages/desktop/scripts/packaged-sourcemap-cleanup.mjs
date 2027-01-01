import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, resolve } from "node:path";

const SOURCEMAP_REFERENCE_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".css"]);
// 只清理位于行首的 sourceMappingURL 注释。压缩后的 bundle 可能在模板字符串里内嵌
// 这段文本（例如内嵌 TypeScript 编译器的 emitter 源码），行中匹配会把该行剩余内容整段
// 吞掉，直接产出语法损坏的产物；真实的 sourcemap 注释总是由构建工具单独成行输出。
const SOURCE_MAPPING_URL_LINE_RE = /(?:^|\r?\n)[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*/g;
const SOURCE_MAPPING_URL_BLOCK_RE =
  /(?:^|\r?\n)[ \t]*\/\*[#@][ \t]*sourceMappingURL=[\s\S]*?\*\/[ \t]*/g;

export function stripSourceMappingUrlComments(source) {
  return source.replace(SOURCE_MAPPING_URL_LINE_RE, "").replace(SOURCE_MAPPING_URL_BLOCK_RE, "");
}

function walkFiles(rootDir, visitor) {
  if (!existsSync(rootDir)) {
    return;
  }

  for (const entry of readdirSync(rootDir)) {
    const entryPath = resolve(rootDir, entry);
    const stat = statSync(entryPath);
    if (stat.isDirectory()) {
      walkFiles(entryPath, visitor);
      continue;
    }
    if (stat.isFile()) {
      visitor(entryPath);
    }
  }
}

export function stripSourceMappingUrlCommentsInDirectory(rootDir) {
  const summary = { filesChanged: 0, referencesRemoved: 0 };
  walkFiles(rootDir, (filePath) => {
    if (!SOURCEMAP_REFERENCE_EXTENSIONS.has(extname(filePath))) {
      return;
    }
    const source = readFileSync(filePath, "utf8");
    const lineReferenceCount = source.match(SOURCE_MAPPING_URL_LINE_RE)?.length ?? 0;
    const blockReferenceCount = source.match(SOURCE_MAPPING_URL_BLOCK_RE)?.length ?? 0;
    const referencesRemoved = lineReferenceCount + blockReferenceCount;
    if (referencesRemoved === 0) {
      return;
    }

    writeFileSync(filePath, stripSourceMappingUrlComments(source));
    summary.filesChanged += 1;
    summary.referencesRemoved += referencesRemoved;
  });
  return summary;
}

export function removeSourceMapFilesInDirectory(rootDir) {
  const summary = { filesRemoved: 0 };
  walkFiles(rootDir, (filePath) => {
    if (extname(filePath) !== ".map") {
      return;
    }

    unlinkSync(filePath);
    summary.filesRemoved += 1;
  });
  return summary;
}

/**
 * 快速路径：直接原地把 app.asar 内的 sourceMappingURL 注释内容替换为等长空格。
 * 不改变文件大小/offset/header，也不需要 extract+repack；仅当包内没有任何 .map 文件时可用
 *（有 .map 仍需完整 repack 删除文件，自动回退旧路径）。写入前后文件长度不变。
 */
export function fastScrubAsarSourceMapsInPlace(appAsarPath) {
  const fd = openSync(appAsarPath, "r");
  let headerSize;
  let pending = Buffer.alloc(0);
  try {
    const prefix = Buffer.alloc(16);
    readSync(fd, prefix, 0, 16, 0);
    headerSize = prefix.readUInt32LE(4);
    pending = Buffer.alloc(headerSize);
    readSync(fd, pending, 0, headerSize, 8);
  } finally {
    closeSync(fd);
  }
  const jsonLen = pending.readUInt32LE(4);
  const header = JSON.parse(pending.toString("utf8", 8, 8 + jsonLen));
  const dataBase = 8 + headerSize;
  const buf = readFileSync(appAsarPath);
  let mapFiles = 0;
  let filesChanged = 0;
  let referencesRemoved = 0;
  let byteMismatch = false;

  const walk = (node, prefix) => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (child.files) {
        walk(child, rel);
        continue;
      }
      if (child.unpacked || child.link || typeof child.size !== "number") continue;
      if (rel.endsWith(".map")) {
        mapFiles += 1;
        continue;
      }
      if (!SOURCEMAP_REFERENCE_EXTENSIONS.has(extname(rel))) continue;
      const start = dataBase + Number(child.offset);
      const end = start + child.size;
      const source = buf.toString("utf8", start, end);
      const lineRefs = source.match(SOURCE_MAPPING_URL_LINE_RE)?.length ?? 0;
      const blockRefs = source.match(SOURCE_MAPPING_URL_BLOCK_RE)?.length ?? 0;
      if (lineRefs + blockRefs === 0) continue;
      const mask = (match) => match.replace(/[^\r\n]/g, " ");
      const masked = source
        .replace(SOURCE_MAPPING_URL_LINE_RE, mask)
        .replace(SOURCE_MAPPING_URL_BLOCK_RE, mask);
      const maskedBuf = Buffer.from(masked, "utf8");
      if (maskedBuf.length !== child.size) {
        byteMismatch = true;
        continue;
      }
      maskedBuf.copy(buf, start);
      filesChanged += 1;
      referencesRemoved += lineRefs + blockRefs;
    }
  };
  walk(header, "");
  if (mapFiles > 0 || byteMismatch) {
    return { fallback: true, mapFiles, byteMismatch, filesChanged, referencesRemoved };
  }
  if (filesChanged > 0) {
    // 原地等长掩码，不修改 header 的 offset/size；与 cost-meter 的 asar 补丁一样不重写 integrity。
    writeFileSync(appAsarPath, buf);
  }
  return { fallback: false, mapFiles, byteMismatch, filesChanged, referencesRemoved, bytes: buf.length };
}

export async function cleanupPackagedSourcemaps({
  appAsarPath,
  resourcesDir,
  runAsarCommand,
  runTimedSync,
  runTimedAsync,
  replaceAppAsarFromStaging,
  pruneStagingDirectory = null,
  logger = console,
  fastInPlace = false,
}) {
  if (existsSync(appAsarPath)) {
    if (fastInPlace) {
      const fast = fastScrubAsarSourceMapsInPlace(appAsarPath);
      if (!fast.fallback) {
        logger.log(
          `[afterPack] fast in-place sourcemap scrub references=${fast.referencesRemoved} files=${fast.filesChanged} (no extract/repack)`,
        );
      } else {
        logger.log(
          `[afterPack] fast scrub not applicable (maps=${fast.mapFiles} mismatch=${fast.byteMismatch}); falling back to extract/repack`,
        );
      }
      if (!fast.fallback) {
        const stripSummary = stripSourceMappingUrlCommentsInDirectory(resourcesDir);
        const mapSummary = removeSourceMapFilesInDirectory(resourcesDir);
        logger.log(
          `[afterPack] resources sourcemap cleanup references=${stripSummary.referencesRemoved} files=${stripSummary.filesChanged} maps=${mapSummary.filesRemoved}`,
        );
        return;
      }
    }
    mkdirSync(tmpdir(), { recursive: true });
    const stagingDir = mkdtempSync(resolve(tmpdir(), "zcode-app-asar-sourcemap-"));
    try {
      runTimedSync("afterPack:sourcemap-cleanup:asar-extract", () =>
        runAsarCommand(["extract", appAsarPath, stagingDir]),
      );
      const stripSummary = stripSourceMappingUrlCommentsInDirectory(stagingDir);
      const mapSummary = removeSourceMapFilesInDirectory(stagingDir);
      const pruneSummary = pruneStagingDirectory ? await pruneStagingDirectory(stagingDir) : null;
      if (
        stripSummary.referencesRemoved > 0 ||
        mapSummary.filesRemoved > 0 ||
        (pruneSummary?.packagesRemoved ?? 0) > 0
      ) {
        if (pruneSummary?.packagesRemoved > 0) {
          logger.log(
            `[afterPack] removed incompatible platform packages count=${pruneSummary.packagesRemoved}: ${pruneSummary.removedNames.join(", ")}`,
          );
        }
        logger.log(
          `[afterPack] stripped sourceMappingURL references=${stripSummary.referencesRemoved} files=${stripSummary.filesChanged} maps=${mapSummary.filesRemoved}`,
        );
        await runTimedAsync("afterPack:sourcemap-cleanup:asar-pack", () =>
          replaceAppAsarFromStaging({ sourceDir: stagingDir, appAsarPath }),
        );
      } else {
        logger.log("[afterPack] app.asar sourcemap cleanup found no references");
      }
    } finally {
      rmSync(stagingDir, { force: true, recursive: true });
    }
  }

  const stripSummary = stripSourceMappingUrlCommentsInDirectory(resourcesDir);
  const mapSummary = removeSourceMapFilesInDirectory(resourcesDir);
  logger.log(
    `[afterPack] resources sourcemap cleanup references=${stripSummary.referencesRemoved} files=${stripSummary.filesChanged} maps=${mapSummary.filesRemoved}`,
  );
}
