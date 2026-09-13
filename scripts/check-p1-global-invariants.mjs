import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyzeRepository, validateAnalysis, validateGovernance } from './p1-global-invariants-lib.mjs';

const repoRoot = realpathSync(resolve(fileURLToPath(new URL('..', import.meta.url))));

function repositoryPaths(root = repoRoot) {
  const output = execFileSync('git', ['-C', root, '-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
  });
  return output.split('\n').filter(Boolean).sort();
}

export function readRepositoryFiles({
  root = repoRoot,
  paths = repositoryPaths(root),
  fileExists = existsSync,
  inspectFile = lstatSync,
  resolveRealPath = realpathSync,
  readFile = readFileSync,
} = {}) {
  const canonicalRoot = resolveRealPath(root);
  return Object.fromEntries(
    paths.flatMap((path) => {
      const candidate = resolve(canonicalRoot, path);
      if (!fileExists(candidate)) return [];
      const stat = inspectFile(candidate);
      if (!stat.isFile()) throw new Error(`invariant input is not a regular file: ${path}`);
      const target = resolveRealPath(candidate);
      const relativeTarget = relative(canonicalRoot, target);
      if (isAbsolute(relativeTarget) || relativeTarget === '..' || relativeTarget.startsWith(`..${sep}`)) {
        throw new Error(`invariant input escapes repository: ${path}`);
      }
      try {
        return [[path, readFile(target, 'utf8')]];
      } catch (error) {
        const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        throw new Error(`invariant input read failed: ${path}: ${cause}`, { cause: error });
      }
    }),
  );
}

export function runGlobalInvariantCheck() {
  const files = readRepositoryFiles();
  const analysis = analyzeRepository(files);
  const failures = [...validateGovernance(files), ...validateAnalysis(analysis)];
  if (failures.length > 0) throw new Error(`P1 global invariant failures:\n${failures.join('\n')}`);

  const { paths: _projectPaths, ...projectSummary } = analysis.projects;
  console.log(JSON.stringify({ outcome: 'PASS', ...analysis, projects: projectSummary }, null, 2));
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runGlobalInvariantCheck();
}
