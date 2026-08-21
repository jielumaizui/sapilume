/** Canonical cross-platform path grammar shared by package, lifecycle and child attestations. */
export interface ArtifactPathV1 {
  readonly path: string;
  readonly pathComparisonKey: string;
  readonly components: readonly string[];
}

const ARTIFACT_COMPONENT = /^[A-Za-z0-9._-]{1,128}$/u;
const WINDOWS_RESERVED_STEM = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu;

export function parseArtifactPathV1(value: string, invalid: (detail: string) => Error): ArtifactPathV1 {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    Buffer.byteLength(value, 'ascii') > 4096 ||
    !/^[\x00-\x7f]+$/u.test(value) ||
    value.startsWith('/') ||
    value.includes('\\') ||
    value.includes(':')
  ) {
    throw invalid('artifact path is not a bounded ASCII relative path');
  }
  const components = value.split('/');
  for (const component of components) {
    const stem = component.split('.')[0] ?? '';
    if (
      !ARTIFACT_COMPONENT.test(component) ||
      component.startsWith('.') ||
      component.endsWith('.') ||
      component === '.' ||
      component === '..' ||
      WINDOWS_RESERVED_STEM.test(stem)
    ) {
      throw invalid('artifact path component is invalid');
    }
  }
  return Object.freeze({
    path: value,
    pathComparisonKey: components.map((part) => part.toLowerCase()).join('/'),
    components,
  });
}

export function validateArtifactPathSetV1(paths: readonly string[], invalid: (detail: string) => Error): readonly ArtifactPathV1[] {
  const parsed = paths
    .map((path) => parseArtifactPathV1(path, invalid))
    .sort((left, right) => (left.pathComparisonKey < right.pathComparisonKey ? -1 : left.pathComparisonKey > right.pathComparisonKey ? 1 : 0));
  for (let index = 1; index < parsed.length; index += 1) {
    const previous = parsed[index - 1]!.pathComparisonKey;
    const current = parsed[index]!.pathComparisonKey;
    if (current === previous || current.startsWith(`${previous}/`)) throw invalid('artifact path set collides');
  }
  return parsed;
}
