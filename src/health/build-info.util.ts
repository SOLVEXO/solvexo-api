import * as fs from 'fs';
import * as path from 'path';

export interface BuildInfo { commit: string; shortCommit: string; branch: string; dirty: boolean; builtAt: string | null; version: string | null }

const UNKNOWN: BuildInfo = { commit: 'unknown', shortCommit: 'unknown', branch: 'unknown', dirty: false, builtAt: null, version: null };

/** dist/build-info.json sits next to dist/main.js (this file is dist/health/build-info.util.js). Never throws: a missing file means "unknown". */
export function readBuildInfo(file = path.join(__dirname, '..', 'build-info.json'), env: NodeJS.ProcessEnv = process.env): BuildInfo {
  let info: BuildInfo;
  try {
    info = { ...UNKNOWN, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    info = { ...UNKNOWN };
  }
  // the platform knows the running commit better than a build step that has no .git (Railway sets RAILWAY_GIT_COMMIT_SHA on every deploy)
  const sha = [env.RAILWAY_GIT_COMMIT_SHA, env.GIT_COMMIT].map((x) => (x ?? '').trim()).find((x) => x.length > 0);
  if (sha) return { ...info, commit: sha, shortCommit: sha.slice(0, 7) };
  return info;
}
