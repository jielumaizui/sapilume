import type { SourceFile } from 'typescript/unstable/ast';
import type { Diagnostic } from 'typescript/unstable/sync';
export function parseSource(path: string, text: string): { source: SourceFile; diagnostics: readonly Diagnostic[] };
export function parseCompilerConfig(path: string): { options: Record<string, unknown>; fileNames: string[] };
