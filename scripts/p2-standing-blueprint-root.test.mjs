import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createPlatformReliabilityCheckContext } from './p2-platform-reliability/check-context.mjs';
import { checkPlatformDenominatorContract } from './p2-platform-reliability/denominator-contract.mjs';
import { inspectBlueprintRoot, parseStandingArguments, requireBlueprintRootArgument } from './p2-standing-blueprint-root.mjs';

const entry = resolve(import.meta.dirname, 'check-p2-standing-consistency.mjs');
const rootModuleUrl = pathToFileURL(resolve(import.meta.dirname, 'p2-standing-blueprint-root.mjs')).href;

function git(root, args) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    ...(process.platform === 'win32' ? { timeout: 30_000 } : {}),
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function withBlueprintFixture(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-standing-root-')));
  try {
    writeFileSync(join(root, 'manifest.json'), '{"status":{"current_slice":"TEST"}}\n');
    git(root, ['init', '--quiet']);
    git(root, ['add', 'manifest.json']);
    git(root, ['-c', 'user.name=Sapilume Test', '-c', 'user.email=sapilume@example.invalid', 'commit', '--quiet', '-m', 'fixture']);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 5 : 0, retryDelay: 100 });
  }
}

// The path-selection integration needs complete synthetic phase histories, using
// real local Git objects so the checker still exercises its provenance checks.
function historicalP5ExecutionFixture(repositoryRoot, blueprintRoot, localSliceStatus, classificationDigest) {
  const text = (root, ...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const blueprint = text(blueprintRoot, 'rev-parse', 'HEAD');
  const commits = text(repositoryRoot, 'rev-list', '--first-parent', '--max-count=10', 'HEAD').split(/\r?\n/u).reverse();
  assert.equal(commits.length, 10);
  const tree = (commit) => text(repositoryRoot, 'rev-parse', `${commit}^{tree}`);
  const slices = ['01', '02', '03', '04', '05', '06A', '06', '07', '08'];
  const receipts = Object.fromEntries(
    slices.map((slice, index) => {
      const commit = commits[index + 1];
      const record = spawnSync('git', ['show', `${commit}:docs/p5-execution-record.md`], {
        cwd: repositoryRoot,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      assert.equal(record.status, 0, record.stderr.toString());
      return [
        slice,
        {
          parent_product_commit: commits[index],
          resulting_product_commit: commit,
          tested_product_tree: tree(commit),
          blueprint_input_commit: blueprint,
          product_execution_record_sha256: createHash('sha256').update(record.stdout).digest('hex'),
        },
      ];
    }),
  );
  return {
    schemaVersion: 'sapilume.p5-execution.v1',
    entry_gate: { disposition: 'SUPERSEDED_BY_USER', p4_candidate_product_commit: commits[0], p4_candidate_product_tree: tree(commits[0]) },
    baseline: {
      product_parent_commit: commits[0],
      product_parent_tree: tree(commits[0]),
      blueprint_input_commit: blueprint,
      provider_snapshot_sha256: 'a'.repeat(64),
    },
    local_slice_status: localSliceStatus,
    local_slice_receipts: receipts,
    migration_version_by_logical_id: Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [
        `P5-M${index + 1}`,
        { status: 'APPLIED', version: 43 + index, slice: index < 8 ? String(index + 1).padStart(2, '0') : '09', covered_by: null },
      ]),
    ),
    migration_after_slice: Object.fromEntries(Array.from({ length: 9 }, (_, index) => [String(index).padStart(2, '0'), 42 + index])),
    connector_contract: 'CONNECTOR_V15',
    restoreSchemaClassificationSha256: classificationDigest,
    productExecutionRecord: 'docs/p5-execution-record.md',
    p5_09_tracks: Object.fromEntries(
      ['platform', 'synthetic_remote', 'real_remote', 'real_user'].map((track) => [
        track,
        track === 'platform'
          ? {
              status: 'IN_PROGRESS',
              tested_product_commit: commits.at(-1),
              tested_product_tree: tree(commits.at(-1)),
              blueprint_input_commit: blueprint,
              evidence_refs: ['04-P5执行证据/path-selection-fixture.md'],
            }
          : { status: 'NOT_STARTED', tested_product_commit: null, tested_product_tree: null, blueprint_input_commit: null, evidence_refs: [] },
      ]),
    ),
  };
}

function currentP6ExecutionFixture(repositoryRoot, blueprintRoot, localSliceStatus, classificationDigest, historicalP5Candidate, schemaVersion) {
  const text = (...args) => {
    const result = spawnSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const order = ['00', '01', '02A', '02B', '03', '04', '05', '06', '07'];
  const commits = text('rev-list', '--first-parent', '--max-count=9', 'HEAD').split(/\r?\n/u).reverse();
  assert.equal(commits.length, order.length);
  const blueprint = inspectBlueprintRoot(blueprintRoot).gitHead;
  return {
    schemaVersion: 'sapilume.p6-execution.v2',
    baseline: { status: 'P6_00_BASELINE_FROZEN', product_commit: commits[0] },
    historical_p5_candidate: historicalP5Candidate,
    productExecutionRecord: 'docs/p6-execution-record.md',
    local_slice_status: localSliceStatus,
    migration_after_slice: Object.fromEntries(order.map((slice, index) => [slice, slice === '07' ? schemaVersion : 52 + index])),
    restoreSchemaClassificationSha256: classificationDigest,
    local_slice_receipts: Object.fromEntries(
      order.slice(1).map((slice, index) => {
        const commit = commits[index + 1];
        const record = spawnSync('git', ['show', `${commit}:docs/p6-execution-record.md`], {
          cwd: repositoryRoot,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        });
        assert.equal(record.status, 0, record.stderr.toString());
        return [
          slice,
          {
            product_parent_commit: commits[index],
            resulting_product_commit: commit,
            tested_product_tree: text('rev-parse', `${commit}^{tree}`),
            blueprint_input_commit: blueprint,
            product_execution_record_sha256: createHash('sha256').update(record.stdout).digest('hex'),
          },
        ];
      }),
    ),
  };
}

test('requires one explicit absolute blueprint root and no implicit environment or checkout fallback', () => {
  assert.throws(() => requireBlueprintRootArgument([]), /P2_STANDING_BLUEPRINT_ROOT_REQUIRED/u);
  assert.throws(() => requireBlueprintRootArgument(['--blueprint-root', 'relative']), /P2_STANDING_BLUEPRINT_ROOT_REQUIRED/u);
  assert.throws(() => parseStandingArguments(['--run-tests', '--run-tests', '--blueprint-root', resolve('x')]), /duplicate --run-tests/u);
  const root = resolve('explicit-blueprint');
  assert.throws(() => parseStandingArguments(['--run-tests', '--', '--blueprint-root', root]), /P2_STANDING_BLUEPRINT_ROOT_REQUIRED/u);
  assert.deepEqual(parseStandingArguments(['--run-tests', '--blueprint-root', root]), { blueprintRoot: root, runTests: true });
});

test('produces the same verified root identity from callers at different checkout depths', () => {
  withBlueprintFixture((root) => {
    const callers = [join(root, 'checkout-a'), join(root, 'nested', 'checkout-b')];
    callers.forEach((caller) => {
      mkdirSync(caller, { recursive: true });
    });
    const source = [
      `import { inspectBlueprintRoot } from ${JSON.stringify(rootModuleUrl)};`,
      `process.stdout.write(JSON.stringify(inspectBlueprintRoot(${JSON.stringify(root)})));`,
    ].join('\n');
    const outputs = callers.map((cwd) =>
      spawnSync(process.execPath, ['--input-type=module', '-e', source], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        ...(process.platform === 'win32' ? { timeout: 30_000 } : {}),
      }),
    );
    outputs.forEach((result) => {
      assert.equal(result.status, 0, result.stderr);
    });
    assert.equal(outputs[0].stdout, outputs[1].stdout);
    const receipt = JSON.parse(outputs[0].stdout);
    assert.equal(receipt.schema, 'P2_STANDING_BLUEPRINT_ROOT_RECEIPT_V1');
    assert.equal(receipt.canonicalPath, root);
    assert.equal(isAbsolute(receipt.canonicalPath), true);
    assert.match(receipt.gitHead, /^[a-f0-9]{40}$/u);
    assert.match(receipt.manifestSha256, /^[a-f0-9]{64}$/u);
    assert.equal(receipt.manifestBytes > 0, true);
    assert.equal(inspectBlueprintRoot(root).manifestSha256, receipt.manifestSha256);
  });
});

test('rejects a missing or wrong root before the standing test child can start', () => {
  for (const args of [['--run-tests'], ['--run-tests', '--blueprint-root', resolve('missing-blueprint-root')]]) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      ...(process.platform === 'win32' ? { timeout: 30_000 } : {}),
    });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /P2_STANDING_BLUEPRINT_ROOT_(?:REQUIRED|INVALID)/u);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /tests [0-9]+|P2_STANDING_BLUEPRINT_ROOT_RECEIPT_V1/u);
  }
});

test('Windows standing entry reads the current support decision and cannot substitute the retired decision', { skip: process.platform !== 'win32' }, () => {
  withBlueprintFixture((root) => {
    const repositoryRoot = resolve(import.meta.dirname, '..');
    const productReadme = readFileSync(join(repositoryRoot, 'README.md'), 'utf8');
    const projection = productReadme.match(/当前(?:产品)?(?:\s+standing|执行投影)[：:]\s*`([^`\r\n]+)`/u)?.[1];
    assert.ok(projection, 'product README must expose the current standing for this path-selection fixture');
    const [currentSlice, nextSlice, migration, connector] = projection.split(' / ');
    const currentStandingBlock = productReadme.match(/<!-- SAPILUME_CURRENT_STANDING_BEGIN -->\s*([^\r\n]+)\s*<!-- SAPILUME_CURRENT_STANDING_END -->/u)?.[1];
    assert.ok(currentStandingBlock, 'product README must expose the structured current standing');
    const structuredStanding = JSON.parse(currentStandingBlock);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.equal(head.status, 0, head.stderr);
    const classificationBytes = readFileSync(join(repositoryRoot, 'scripts/p2-restore-schema-classification.v1.json'));
    const classification = JSON.parse(classificationBytes.toString('utf8'));
    const pendingRemoteCell = () => ({
      status: 'PENDING',
      fullCommit: null,
      runId: null,
      runUrl: null,
      jobId: null,
      runnerImage: null,
      artifactHash: null,
      receiptPath: null,
      receiptDigest: null,
    });
    const p3LocalSliceStatus = Object.fromEntries(['00', '01', '02', '03', '04', '05', '06'].map((slice) => [slice, 'IMPLEMENTED']));
    const historicalLocalSliceStatus = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [String(index).padStart(2, '0'), index === 9 ? 'IN_PROGRESS' : 'IMPLEMENTED']),
    );
    const classificationDigest = createHash('sha256').update(classificationBytes).digest('hex');
    const status = {
      phase: currentSlice,
      product_source: currentSlice,
      current_slice: currentSlice,
      next_slice: nextSlice,
      migration: `${migration.replace('SAPILUME_GLOBAL_V1_', 'SAPILUME_GLOBAL_V1_MIGRATIONS_')}_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY`,
      connector_contract: connector,
      current_product_head: head.stdout.trim(),
      p3_execution: {
        local_slice_status: p3LocalSliceStatus,
        restoreSchemaClassificationSha256: classificationDigest,
      },
      p4_execution: {
        local_slice_status: historicalLocalSliceStatus,
        restoreSchemaClassificationSha256: classificationDigest,
        productExecutionRecord: 'docs/p4-execution-record.md',
      },
      p5_execution: historicalP5ExecutionFixture(repositoryRoot, root, historicalLocalSliceStatus, classificationDigest),
      p6_execution: currentP6ExecutionFixture(
        repositoryRoot,
        root,
        structuredStanding.localSliceStatus,
        classificationDigest,
        head.stdout.trim(),
        classification.schemaVersion,
      ),
      p2_06_reliability: {
        local_slice_status: {
          A: 'CLOSED',
          B: 'LOCAL_VERIFIED',
          C: 'LOCAL_VERIFIED',
          D: 'LOCAL_VERIFIED',
          E: 'LOCAL_VERIFIED',
          F: 'LOCAL_VERIFIED',
          G: 'LOCAL_VERIFIED',
          H: 'LOCAL_VERIFIED',
          I: 'IN_PROGRESS',
        },
        windows_remote_evidence: {
          orchestratorWorkflowId: 'p2-windows-validation',
          shared_preflight: { workflowId: 'p2-windows-shared-preflight', x64: pendingRemoteCell() },
          full_x64_suites: Object.fromEntries(
            ['claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode'].map((suite) => [
              `p2-${suite}-windows`,
              { x64: pendingRemoteCell() },
            ]),
          ),
        },
        windows_support_policy: {
          x64: 'FORMAL_SUPPORT',
          arm64: 'NOT_SUPPORTED',
          arm64AgentSuiteCertification: 'NOT_APPLICABLE',
          arm64PhysicalEvidence: 'NOT_APPLICABLE',
          productCiSync: 'LOCAL_VERIFIED',
        },
        release_boundary: {
          production_trust_signing: 'PENDING',
          real_user_content: 'PENDING',
          user_visual_signoff: 'PENDING',
          current_user_cutover: 'NOT_STARTED',
          release: 'NOT_STARTED',
          release_publication: 'NOT_STARTED',
        },
      },
    };
    status.p4_execution.platform_validation = {
      testedProductCommit: status.p5_execution.entry_gate.p4_candidate_product_commit,
      testedProductTree: status.p5_execution.entry_gate.p4_candidate_product_tree,
    };
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({
        next_step: 'P3_07_INDEPENDENT_PLATFORM_VALIDATION_NOT_STARTED_REQUIRES_SEPARATE_AUTHORIZATION',
        status,
      }),
    );
    const currentDecision = '00-入口与当前架构/2026-08-23-Sapilume-Windows-x64唯一支持与ARM64退出裁决-v1.md';
    const retiredDecision = '00-入口与当前架构/2026-08-22-Sapilume-Windows-x64正式支持与ARM64兼容性预览裁决-v1.md';
    const currentText = [
      `> 当前执行投影：\`${projection}\``,
      '<!-- SAPILUME_CURRENT_STANDING_BEGIN -->',
      JSON.stringify(structuredStanding),
      '<!-- SAPILUME_CURRENT_STANDING_END -->',
      'P2_06I_CLOSURE_PREDICATE_V3',
      '',
    ].join('\n');
    const classificationDesign = [
      ['SEED_FROM_CURRENT_BUILD', '`SEED_FROM_CURRENT_BUILD` exact objects：'],
      ['TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE', '`TARGET_EPHEMERAL_BOOTSTRAP` exact object'],
      ['RESTORE', '`RESTORE` exact objects：'],
      ['BLOCK_IF_NONEMPTY', '`BLOCK_IF_NONEMPTY` exact objects'],
      ['REBUILD', '`REBUILD` exact objects'],
      ['DISCARD_AS_DEVICE_LOCAL', '`DISCARD_AS_DEVICE_LOCAL` exact objects'],
    ]
      .map(([category, marker]) => {
        const names = classification.objects.filter((object) => object.category === category).map((object) => `\`${object.objectName}\``);
        return `${marker}\n${names.join('、')}`;
      })
      .join('\n\n');
    const write = (path, text) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write('04-P5执行证据/path-selection-fixture.md', 'Synthetic evidence for current support-decision path selection.\n');
    for (const path of [
      'README.md',
      'AGENTS.md',
      'CONTEXT.md',
      currentDecision,
      '00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md',
      '02-P3详细设计/2026-08-30-Sapilume-P3任务认知闭环与真实Action准入详细设计-v1.md',
      '02-P4详细设计/2026-09-16-Sapilume-P4受控Evolution与产品成熟度详细设计-v1.md',
      '02-P5详细设计/2026-09-19-Sapilume-P5判断标准主动复盘与外部证据闭环详细设计-v1.md',
      '02-P2详细设计/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性详细设计-v1.md',
      '03-P2实施计划/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性实施计划-v1.md',
      '90-来源与完整性/来源清单.md',
    ])
      write(path, currentText);
    write('03-P4实施计划/2026-09-16-Sapilume-P4受控Evolution与产品成熟度实施计划-v1.md', `${currentText}\n${classificationDesign}\n\n当前最终schema没有view\n`);
    write(
      '03-P5实施计划/2026-09-20-Sapilume-P5判断标准主动复盘与外部证据闭环实施计划-v1.md',
      `${currentText}\n${classificationDesign}\n\n当前最终schema没有view\n`,
    );
    write(
      '03-P6实施计划/2026-09-26-Sapilume-P6持续能力学习自适应与自主运行实施计划-v1.md',
      `${currentText}\n${classificationDesign}\n\n当前最终schema没有view\n`,
    );
    for (const path of [
      '01-完整系统设计/2026-08-04-Sapilume完整系统设计-v1.md',
      '01-完整系统设计/2026-08-04-Sapilume完整能力与阶段路线图-v1.md',
      '04-P2执行证据/P2-00/README.md',
    ])
      write(path, 'CURRENT_STANDING_SUPERSEDES_THIS_POINT_IN_TIME_SECTION\n');
    const run = () =>
      spawnSync(process.execPath, [entry, '--blueprint-root', root], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      });

    write(retiredDecision, 'HISTORICAL_ONLY\nP2_06I_CLOSURE_PREDICATE_V2\n');
    const baseline = run();
    assert.equal(baseline.status, 0, baseline.stderr);
    rmSync(join(root, retiredDecision));
    const withoutHistory = run();
    assert.equal(withoutHistory.status, 0, withoutHistory.stderr);

    write(retiredDecision, currentText);
    write(currentDecision, '> 当前执行投影：`WRONG`\nP2_06I_CLOSURE_PREDICATE_V2\n');
    const tampered = run();
    assert.equal(tampered.status, 1, tampered.stderr);
    const errors = JSON.parse(tampered.stderr).errors;
    assert.deepEqual(errors, ['windowsSupportDecision does not reference only P2_06I_CLOSURE_PREDICATE_V3']);
    rmSync(join(root, currentDecision));
    const missing = run();
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /ENOENT/u);
    assert.ok(missing.stderr.replaceAll('\\', '/').includes(currentDecision));
  });
});

test('kills removal of the explicit blueprint root from the formal denominator', () => {
  const repositoryRoot = resolve(import.meta.dirname, '..');
  const fail = (message) => {
    throw new Error(message);
  };
  const baseline = createPlatformReliabilityCheckContext(repositoryRoot, fail);
  checkPlatformDenominatorContract(baseline);
  assert.throws(
    () =>
      checkPlatformDenominatorContract({
        ...baseline,
        read(path) {
          const source = baseline.read(path);
          return path === 'scripts/p2-06-local-gate.mjs'
            ? source.replace("  ['check:p2-standing', '--blueprint-root', blueprintRoot],", "  ['check:p2-standing'],")
            : source;
        },
      }),
    /H total gate omits or reorders/u,
  );
});

test('requires current browser evidence before the coverage consumer without omitting either gate', () => {
  const baseline = createPlatformReliabilityCheckContext(resolve(import.meta.dirname, '..'), (message) => {
    throw new Error(message);
  });
  checkPlatformDenominatorContract(baseline);
  const ordered = "  ['test:e2e'],\n  ['test:coverage'],";
  assert.ok(baseline.read('scripts/p2-06-local-gate.mjs').includes(ordered));
  for (const replacement of ["  ['test:coverage'],\n  ['test:e2e'],", "  ['test:coverage'],", "  ['test:e2e'],"]) {
    assert.throws(
      () =>
        checkPlatformDenominatorContract({
          ...baseline,
          read(path) {
            const source = baseline.read(path);
            return path === 'scripts/p2-06-local-gate.mjs' ? source.replace(ordered, replacement) : source;
          },
        }),
      /H total gate omits or reorders/u,
    );
  }
});
