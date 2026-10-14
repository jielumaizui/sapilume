import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { API } from 'typescript/unstable/sync';
import { createVirtualFileSystem } from 'typescript/unstable/fs';

const syntaxRoot = join(tmpdir(), 'sapilume-syntax');
const configPath = join(syntaxRoot, 'tsconfig.json');
const sourcePaths = Object.fromEntries(
  ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].map((extension) => [extension, join(syntaxRoot, `input-${extension.slice(1)}${extension}`)]),
);
const syntaxFiles = createVirtualFileSystem({
  [configPath]: JSON.stringify({
    compilerOptions: { allowJs: true, noLib: true, noResolve: true, target: 'esnext', jsx: 'preserve' },
    files: Object.values(sourcePaths),
  }),
  ...Object.fromEntries(Object.values(sourcePaths).map((path) => [path, ''])),
});
let syntaxApi;
process.on('exit', () => syntaxApi?.close());

/** One parser process owns isolated virtual input; no import resolution or user project loading. */
export function parseSource(path, text) {
  const extension = ['.js', '.jsx', '.mjs', '.cjs', '.tsx'].includes(extname(path)) ? extname(path) : '.ts';
  const sourcePath = sourcePaths[extension];
  syntaxFiles.writeFile(sourcePath, text);
  syntaxApi ??= new API({ fs: syntaxFiles });
  const snapshot = syntaxApi.updateSnapshot({ openProjects: [configPath], fileChanges: { changed: [sourcePath] } });
  try {
    const project = snapshot.getProject(configPath);
    const source = project.program.getSourceFile(sourcePath);
    if (source === undefined) throw new Error(`SOURCE_PARSE_FAILED: ${path}`);
    return { source, diagnostics: project.program.getSyntacticDiagnostics(sourcePath) };
  } finally {
    snapshot.dispose();
    syntaxApi.clearSourceFileCache();
  }
}

export function parseCompilerConfig(path) {
  const api = new API();
  try {
    return api.parseConfigFile(path);
  } finally {
    api.close();
  }
}
