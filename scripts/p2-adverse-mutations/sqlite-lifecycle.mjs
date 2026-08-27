const lifecycleSuite = 'src/composition/core-stack-lifecycle.test.ts';

export const mutations =
  process.platform === 'win32'
    ? [
        {
          name: 'Windows replacement settles every writer before reporting failure',
          target: 'apps/core/src/composition/windows-core-stack-lifecycle.ts',
          search: 'const results = await Promise.allSettled(unsettled.map((owner) => Promise.resolve().then(owner.retire)));',
          replacement: 'const results = await Promise.all(unsettled.map((owner) => Promise.resolve().then(owner.retire)));',
          suite: lifecycleSuite,
          testNamePattern: 'settles every Windows writer and retries only the failed writer',
        },
        {
          name: 'Windows replacement settles every child before reporting failure',
          target: 'apps/core/src/composition/windows-core-stack-lifecycle.ts',
          search: 'const results = await Promise.allSettled(pending.map((owner) => Promise.resolve().then(owner.retire)));',
          replacement: 'const results = await Promise.all(pending.map((owner) => Promise.resolve().then(owner.retire)));',
          suite: lifecycleSuite,
          testNamePattern: 'does not drain or close the database while a Windows child process is unsettled',
        },
        {
          name: 'Windows database close requires every owner artifact cleanup receipt',
          target: 'apps/core/src/composition/windows-core-stack-lifecycle.ts',
          search: "databaseCloseSafe: writersSettled && childProcessesSettled && ownerArtifactsClean && checkpoint !== 'PENDING',",
          replacement: "databaseCloseSafe: writersSettled && childProcessesSettled && checkpoint !== 'PENDING',",
          suite: lifecycleSuite,
          testNamePattern: 'retains exact Office cleanup ownership without closing the database',
        },
        {
          name: 'Windows database retirement closes only through the closed-WAL receipt port',
          target: 'apps/core/src/composition/windows-core-stack-lifecycle.ts',
          search: '      closedWriteAheadLog = database.closeRetiredWriteAheadLog();',
          replacement: '      database.close();',
          suite: lifecycleSuite,
          testNamePattern: 'reports a checkpoint failure only after every writer and child has settled',
        },
        {
          name: 'Windows serialization requires an exact closed-WAL receipt',
          target: 'apps/core/src/composition/windows-core-stack-lifecycle.ts',
          search: 'serializationSafe: stackReceipt.ownerGraphClosed && databaseClosed && closedWriteAheadLog !== null,',
          replacement: 'serializationSafe: stackReceipt.ownerGraphClosed && databaseClosed,',
          suite: lifecycleSuite,
          testNamePattern: 'fails closed when database close settles without a closed-WAL receipt',
        },
        {
          name: 'Windows missing closed-WAL receipt remains a recorded retirement failure',
          target: 'apps/core/src/composition/windows-core-stack-lifecycle.ts',
          search: "if (databaseClosed && closedWriteAheadLog === null) failures.push(new Error('WINDOWS_CLOSED_WAL_RECEIPT_MISSING'));",
          replacement: "if (false) failures.push(new Error('WINDOWS_CLOSED_WAL_RECEIPT_MISSING'));",
          suite: lifecycleSuite,
          testNamePattern: 'fails closed when database close settles without a closed-WAL receipt',
        },
        {
          name: 'Windows candidate publication requires a complete drained receipt',
          target: 'apps/core/src/composition/windows-core-stack-lifecycle.ts',
          search: "if (receipt.phase === 'COMPLETE' && receipt.serializationSafe && receipt.closedWriteAheadLog?.checkpointOutcome === 'DRAINED') {",
          replacement: 'if (receipt.serializationSafe) {',
          suite: lifecycleSuite,
          testNamePattern: 'publishes the lifecycle-owned Windows replacement disposition',
        },
        {
          name: 'Windows unchanged-database reopen requires every owner cleanup receipt',
          target: 'apps/core/src/composition/windows-core-stack-lifecycle.ts',
          search: '    receipt.ownerArtifactsClean &&\n    receipt.ownerGraphClosed &&',
          replacement: '    true &&',
          suite: lifecycleSuite,
          testNamePattern: 'publishes the lifecycle-owned Windows replacement disposition',
        },
      ]
    : [];
