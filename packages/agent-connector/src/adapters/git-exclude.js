/**
 * Keep a folder we write into the user's project out of git, without touching
 * their tracked .gitignore: one line in the repository's own `info/exclude`.
 *
 * The workspace skill files hold the live workspace token. Without this a
 * `git add -A` in the project staged them.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const COMMENT = '# Added by OpenAgents: workspace skill files hold the workspace token';

// Folders already excluded in this process. Only successes are remembered, so
// a folder that becomes a repository later (`git init`) is still picked up.
const done = new Set();

/**
 * The repository `dir` is in: `{ workTree, commonDir }`, or null. `.git` may be
 * a folder, or a file pointing at one (linked work trees, submodules); a linked
 * work tree reads `info/exclude` from the main repository (its `commondir`).
 */
function findGitRepo(dir) {
  let current = dir;
  for (;;) {
    const dotGit = path.join(current, '.git');
    let stat = null;
    try { stat = fs.statSync(dotGit); } catch {}
    if (stat) {
      let gitDir = null;
      if (stat.isDirectory()) gitDir = dotGit;
      else if (stat.isFile()) {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf-8'));
        if (m) gitDir = path.resolve(current, m[1]);
      }
      if (!gitDir || !fs.statSync(gitDir).isDirectory()) return null;
      let commonDir = gitDir;
      try {
        const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf-8').trim();
        if (common) commonDir = path.resolve(gitDir, common);
      } catch {}
      if (!fs.statSync(commonDir).isDirectory()) return null;
      return { workTree: current, commonDir };
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** The exclude line for a folder: anchored at the work tree, that folder only. */
function excludePattern(workTree, dir) {
  const rel = path.relative(workTree, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || /[\r\n]/.test(rel)) return '';
  const parts = rel.split(path.sep).map((part) => part.replace(/[\\*?[\]]/g, '\\$&'));
  // A trailing space would be dropped by git unless escaped.
  return `/${parts.join('/')}/`.replace(/ \/$/, '\\ /');
}

/**
 * Exclude the folder `dir` (and what is in it) from the git repository it is
 * in, if any. Adds the line once; never throws. Returns true when the line is
 * in place.
 */
function excludeDirFromGit(dir, { log } = {}) {
  if (!dir) return false;
  if (done.has(dir)) return true;
  try {
    const real = fs.realpathSync(dir);
    const repo = findGitRepo(real);
    if (!repo) return false;
    const pattern = excludePattern(repo.workTree, real);
    if (!pattern) return false;
    const infoDir = path.join(repo.commonDir, 'info');
    const file = path.join(infoDir, 'exclude');
    let existing = '';
    try { existing = fs.readFileSync(file, 'utf-8'); } catch {}
    const lines = existing.split(/\r?\n/);
    if (!lines.includes(pattern)) {
      fs.mkdirSync(infoDir, { recursive: true });
      const sep = (!existing || existing.endsWith('\n')) ? '' : '\n';
      const comment = lines.includes(COMMENT) ? '' : `${COMMENT}\n`;
      fs.writeFileSync(file, `${existing}${sep}${comment}${pattern}\n`);
      if (log) log(`Excluded ${pattern} from git in ${file}`);
    }
    done.add(dir);
    return true;
  } catch (e) {
    if (log) { try { log(`Could not exclude ${dir} from git (${e.message})`); } catch {} }
    return false;
  }
}

module.exports = { excludeDirFromGit, findGitRepo, excludePattern };
