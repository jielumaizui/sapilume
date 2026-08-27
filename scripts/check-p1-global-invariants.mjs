import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeRepository, validateAnalysis, validateGovernance } from './p1-global-invariants-lib.mjs';

const repoRoot = realpathSync(resolve(fileURLToPath(new URL('..', import.meta.url))));

function repositoryPaths() {
  const output = execFileSync('git', ['-C', repoRoot, '-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
  });
  return output.split('\n').filter(Boolean).sort();
}

function readRepository() {
  return Object.fromEntries(
    repositoryPaths().flatMap((path) => {
      const candidate = resolve(repoRoot, path);
      if (!existsSync(candidate)) return [];
      const stat = lstatSync(candidate);
      if (!stat.isFile()) throw new Error(`invariant input is not a regular file: ${path}`);
      const target = realpathSync(candidate);
      const relativeTarget = relative(repoRoot, target);
      if (isAbsolute(relativeTarget) || relativeTarget === '..' || relativeTarget.startsWith(`..${sep}`)) {
        throw new Error(`invariant input escapes repository: ${path}`);
      }
      try {
        return [[path, readFileSync(target, 'utf8')]];
      } catch {
        return [];
      }
    }),
  );
}

const files = readRepository();
const analysis = analyzeRepository(files);
const failures = [...validateGovernance(files), ...validateAnalysis(analysis)];
if (failures.length > 0) throw new Error(`P1 global invariant failures:\n${failures.join('\n')}`);

const { paths: _projectPaths, ...projectSummary } = analysis.projects;
console.log(JSON.stringify({ outcome: 'PASS', ...analysis, projects: projectSummary }, null, 2));
