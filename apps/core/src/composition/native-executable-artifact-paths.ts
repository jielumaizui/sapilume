/** Native executable entries shared by publication and the restricted package candidate attestor. */
export function nativeExecutableArtifactPaths(platform: NodeJS.Platform): ReadonlySet<string> {
  return new Set(platform === 'darwin' ? ['core/database-checkpoint'] : []);
}
