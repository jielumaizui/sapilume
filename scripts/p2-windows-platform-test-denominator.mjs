import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PACKAGE_SCOPE = 'PACKAGE';
const SHARED_PREFLIGHT_SCOPE = 'SHARED_PREFLIGHT';
const GATE_INVOCATIONS = Object.freeze({
  [PACKAGE_SCOPE]: Object.freeze({
    path: 'scripts/p2-package-gate.mjs',
    text: "checkWindowsPlatformTestDenominator(REPOSITORY_ROOT, 'PACKAGE', fail)",
  }),
  [SHARED_PREFLIGHT_SCOPE]: Object.freeze({
    path: 'scripts/p2-windows-shared-preflight.mjs',
    text: "checkWindowsPlatformTestDenominator(REPOSITORY_ROOT, 'SHARED_PREFLIGHT', fail)",
  }),
});

export const WINDOWS_PLATFORM_TEST_CASES = Object.freeze([
  Object.freeze({
    id: 'PACKAGE_CANDIDATE_PERMISSION_ENVELOPE',
    scope: PACKAGE_SCOPE,
    disposition: 'EXECUTED',
    gatePath: 'scripts/p2-package-gate.mjs',
    gateFilter: "'src/composition/package-candidate-permission-adverse.test.ts'",
    sourcePath: 'apps/core/src/composition/package-candidate-permission-adverse.test.ts',
    title: 'actually denies profile/service reads, root-external writes, spawn, worker, addon, links, inherited secrets and extra FDs',
    assertionCount: 7,
  }),
  Object.freeze({
    id: 'PREVIOUS_BUILD_OPAQUE_V3_ROLLBACK',
    scope: PACKAGE_SCOPE,
    disposition: 'EXECUTED',
    gatePath: 'scripts/p2-package-gate.mjs',
    gateFilter: "'src/composition/e-build-v3-rollback.integration.test.ts'",
    sourcePath: 'apps/core/src/composition/e-build-v3-rollback.integration.test.ts',
    title: 'runs a real previous-build process against an opaque v3 store and acknowledges only the stable projection',
    assertionCount: 8,
  }),
  Object.freeze({
    id: 'POSIX_EXTERNALLY_WRITABLE_PUBLICATION_DIRECTORY',
    scope: SHARED_PREFLIGHT_SCOPE,
    disposition: 'NOT_APPLICABLE',
    gatePath: 'scripts/p2-windows-shared-preflight.mjs',
    gateFilter: "'src/composition/fs-target-discipline.test.ts'",
    sourcePath: 'apps/core/src/composition/fs-target-discipline.test.ts',
    title: 'refuses an externally writable publication directory before it can reserve a target leaf',
    assertionCount: 1,
    replacement: Object.freeze({
      gateFilter: "'src/safe-files.test.ts'",
      sourcePath: 'packages/agent-connector-bridge/src/safe-files.test.ts',
      title: 'seals and then exactly re-verifies one directory and file through the native owner',
      assertionCount: 6,
    }),
  }),
]);

function requiredText(source, expected, fail, detail) {
  if (!source.includes(expected)) fail(detail);
}

function executedTestDeclaration(testCase) {
  return `it('${testCase.title}', async () => {\n    expect.assertions(${testCase.assertionCount});`;
}

function notApplicableTestDeclaration(testCase) {
  return `it.skipIf(process.platform === 'win32')('${testCase.title}', () => {\n    expect.assertions(${testCase.assertionCount});`;
}

function replacementTestDeclaration(replacement) {
  return `it('${replacement.title}', () => {\n    expect.assertions(${replacement.assertionCount});`;
}

export function checkWindowsPlatformTestDenominator(root, scope, fail) {
  if (![PACKAGE_SCOPE, SHARED_PREFLIGHT_SCOPE].includes(scope)) fail(`unknown Windows platform test scope ${scope}`);
  const invocation = GATE_INVOCATIONS[scope];
  const invokingGate = readFileSync(join(root, invocation.path), 'utf8');
  requiredText(invokingGate, invocation.text, fail, `${scope} gate bypasses the Windows platform-test denominator`);
  const selected = WINDOWS_PLATFORM_TEST_CASES.filter((testCase) => testCase.scope === scope);
  for (const testCase of selected) {
    const gate = readFileSync(join(root, testCase.gatePath), 'utf8');
    const source = readFileSync(join(root, testCase.sourcePath), 'utf8');
    requiredText(gate, testCase.gateFilter, fail, `${testCase.id} is absent from its formal gate`);
    if (testCase.disposition === 'EXECUTED') {
      requiredText(source, executedTestDeclaration(testCase), fail, `${testCase.id} can pass without its exact assertion denominator`);
      if (source.includes(`if (process.platform === 'win32') return;`)) fail(`${testCase.id} restores a zero-assertion Windows return`);
      continue;
    }
    requiredText(source, notApplicableTestDeclaration(testCase), fail, `${testCase.id} is not explicitly marked NOT_APPLICABLE on Windows`);
    const replacement = testCase.replacement;
    if (replacement === undefined) fail(`${testCase.id} has no Windows replacement owner`);
    requiredText(gate, replacement.gateFilter, fail, `${testCase.id} omits its Windows DACL replacement from the formal gate`);
    const replacementSource = readFileSync(join(root, replacement.sourcePath), 'utf8');
    requiredText(
      replacementSource,
      replacementTestDeclaration(replacement),
      fail,
      `${testCase.id} Windows DACL replacement can pass without its exact assertion denominator`,
    );
  }
  return Object.freeze({
    schema: 'P2_WINDOWS_PLATFORM_TEST_DENOMINATOR_V1',
    scope,
    cases: Object.freeze(
      selected.map((testCase) =>
        Object.freeze({
          id: testCase.id,
          disposition: testCase.disposition,
          test: Object.freeze({
            sourcePath: testCase.sourcePath,
            title: testCase.title,
            assertionCount: testCase.assertionCount,
          }),
          windowsReplacement:
            testCase.disposition === 'EXECUTED'
              ? null
              : Object.freeze({
                  sourcePath: testCase.replacement.sourcePath,
                  title: testCase.replacement.title,
                  assertionCount: testCase.replacement.assertionCount,
                }),
        }),
      ),
    ),
  });
}
