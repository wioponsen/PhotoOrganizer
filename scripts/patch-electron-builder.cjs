// Persistable patch: scripts/patch-electron-builder.cjs (idempotent; run via "postinstall").
// Applies a small fix to app-builder-lib/out/util/electronGet.js (version 26.18.x):
// on Windows, if a leftover <appOutDir>.tmp staging dir cannot be removed (EBUSY/EPERM from a
// previous crashed build / AV / locked default_app.asar), fall back to a unique staging dir
// instead of aborting the build. No-op on other versions (logs a message).
const fs = require('fs')
const path = require('path')

const TARGET_REL = path.join('app-builder-lib', 'out', 'util', 'electronGet.js')
const MARK = '/* M5-WIN-TMP-FALLBACK */'
const MARK2 = '/* M5-WIN-OUTDIR-FALLBACK */'

function findTarget (root) {
  const candidates = [
    path.join(root, 'node_modules', TARGET_REL),
    path.join(root, 'node_modules', 'electron-builder', 'node_modules', TARGET_REL)
  ]
  return candidates.find((p) => fs.existsSync(p))
}

function patch (root) {
  const target = findTarget(root)
  if (!target) return { ok: false, reason: 'electronGet.js not found' }
  let src = fs.readFileSync(target, 'utf8')
  const already1 = src.includes(MARK)
  const already2 = src.includes(MARK2)
  if (already1 && already2) return { ok: true, changed: false, target }
  const oldHead = `async function extractArchive(file, dir) {
    const tmpDir = \`\${dir}.tmp\`;
    await fs.mkdir(tmpDir, { recursive: true });
    const release = await lockfile.lock(tmpDir, {
        // 100 retries (not 15) so concurrent callers wait out a slow first extraction instead of failing
        // with ELOCKED; the update heartbeat keeps an in-progress holder's lock fresh against \`stale\`.
        retries: { retries: 100, minTimeout: 1000, maxTimeout: 5000 },
        stale: 120000, // Increased from 60s to allow long-running extractions
    });
    try {
        // rm + mkdir happen AFTER acquiring the lock so no concurrent caller can clear our tmpDir mid-extraction
        await fs.rm(tmpDir, { recursive: true, force: true });
        await fs.mkdir(tmpDir, { recursive: true });`
  const newHead = `${MARK}
async function extractArchive(file, dir) {
    let tmpDir = \`\${dir}.tmp\`;
    if (process.platform === "win32") {
        await fs.mkdir(tmpDir, { recursive: true });
        let stale = false;
        try {
            await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
        }
        catch (e) {
            if (e && (e.code === "EBUSY" || e.code === "EPERM" || e.code === "EACCES")) stale = true;
            else throw e;
        }
        if (stale) {
            const fresh = \`\${dir}.tmp-\${process.pid}-\${Date.now()}\`;
            builder_util_1.log.warn({ oldTmpDir: tmpDir, tmpDir: fresh }, "stale staging directory is locked; using a fresh one");
            tmpDir = fresh;
        }
        await fs.mkdir(tmpDir, { recursive: true });
    }
    const lockOpts = {
        // 100 retries (not 15) so concurrent callers wait out a slow first extraction instead of failing
        // with ELOCKED; the update heartbeat keeps an in-progress holder's lock fresh against \`stale\`.
        retries: { retries: 100, minTimeout: 1000, maxTimeout: 5000 },
        stale: 120000, // Increased from 60s to allow long-running extractions
    };
    let release = async () => {};
    if (process.platform !== "win32") {
        await fs.mkdir(tmpDir, { recursive: true });
        release = await lockfile.lock(tmpDir, lockOpts);
    }
    else {
        // win32: tmpDir was prepared above; take the lock now (brief retries only — a leftover lock dir
        // from an interrupted run is not fatal because the fallback dir is unique).
        try {
            release = await lockfile.lock(tmpDir, { retries: { retries: 3, minTimeout: 250, maxTimeout: 1000 }, stale: 120000 });
        }
        catch (e) {
            builder_util_1.log.warn({ tmpDir, error: e.message }, "could not lock staging directory; continuing without lock");
        }
    }
    try {
        // rm + mkdir happen AFTER acquiring the lock so no concurrent caller can clear our tmpDir mid-extraction
        if (process.platform !== "win32") {
            await fs.rm(tmpDir, { recursive: true, force: true });
            await fs.mkdir(tmpDir, { recursive: true });
        }`
  if (!already1) {
    if (!src.includes(oldHead)) return { ok: false, reason: 'unexpected electronGet.js content (already fixed upstream?) — skipping', target }
    src = src.replace(oldHead, newHead)
  }
  // Stage 2: tolerate a locked existing appOutDir (<outDir>, e.g. release/win-unpacked) on Windows.
  // In 26.18 extractArchive ends with: await fs.rm(dir, ...); await moveDirAtomic(tmpDir, dir);
  // If a file inside dir (typically resources/default_app.asar) is locked, fs.rm throws EBUSY and aborts.
  if (!already2) {
    const tailOld = `        await fs.rm(dir, { recursive: true, force: true });
        await moveDirAtomic(tmpDir, dir);`
    if (!src.includes(tailOld)) return { ok: false, reason: 'unexpected extractArchive tail — cannot apply stage 2', target }
    const tailNew = `${MARK2}
        if (process.platform === "win32") {
            try {
                await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
                await moveDirAtomic(tmpDir, dir);
            }
            catch (e) {
                if (!e || !["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw e;
                builder_util_1.log.warn({ dir, error: e.message }, "existing appOutDir is locked; moving it aside and retrying");
                const oldDir = \`\${dir}.old-\${Date.now()}\`;
                try {
                    await fs.rename(dir, oldDir);
                    await moveDirAtomic(tmpDir, dir);
                }
                catch (e2) {
                    builder_util_1.log.warn({ dir, oldDir, error: e2.message }, "could not move locked dir aside; merging staging dir into it (some locked files may be left stale)");
                    const mergeDir = async (srcDir, dstDir) => {
                        await fs.mkdir(dstDir, { recursive: true });
                        for (const ent of await fs.readdir(srcDir, { withFileTypes: true })) {
                            const sPath = path.join(srcDir, ent.name);
                            const dPath = path.join(dstDir, ent.name);
                            if (ent.isDirectory()) {
                                await mergeDir(sPath, dPath);
                            }
                            else {
                                try {
                                    await fs.copyFile(sPath, dPath);
                                }
                                catch (ce) {
                                    builder_util_1.log.warn({ file: dPath, error: ce.message }, "could not overwrite locked file during merge; leaving old copy");
                                }
                            }
                        }
                    };
                    await mergeDir(tmpDir, dir);
                    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch(() => {});
                }
            }
        }
        else {
            await fs.rm(dir, { recursive: true, force: true });
            await moveDirAtomic(tmpDir, dir);
        }`
    src = src.replace(tailOld, tailNew)
  }
  fs.writeFileSync(target, src)
  return { ok: true, changed: true, target }
}

module.exports = { patch, MARK, MARK2 }
if (require.main === module) {
  const root = path.resolve(__dirname, '..')
  const res = patch(root)
  if (!res.ok) {
    console.warn('[patch-electron-builder] skipped:', res.reason)
  } else {
    console.log('[patch-electron-builder]', res.changed ? 'patched' : 'already patched', path.relative(root, res.target))
  }
}
