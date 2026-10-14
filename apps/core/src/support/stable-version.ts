/** Compare stable release versions without admitting prereleases or malformed probe output. */
export function stableVersionAtLeast(version: string | null, minimum: string): boolean {
  const parse = (value: string): number[] | null => {
    if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(value)) return null;
    const parts = value.split('.').map(Number);
    return parts.every(Number.isSafeInteger) ? parts : null;
  };
  const actual = version === null ? null : parse(version);
  const floor = parse(minimum);
  if (actual === null || floor === null) return false;
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] !== floor[index]) return actual[index]! > floor[index]!;
  }
  return true;
}

/** Parse the complete native CLI output before applying stable release admission. */
export function stableReleaseFromOutput(output: string, format: RegExp): string | null {
  const version = format.exec(output.trim())?.[1] ?? null;
  return stableVersionAtLeast(version, '0.0.0') ? version : null;
}
