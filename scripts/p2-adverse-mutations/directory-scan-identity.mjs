export const mutations = [
  {
    name: 'directory acceptance rechecks the pinned root after preparation',
    target: 'apps/core/src/modules/source-evidence/source-directory-scan-anchor.ts',
    search: 'const root = directoryScan.open(this.root.name, this.root.dev, this.root.ino);\ndirectoryScan.close(root);',
    replacement: 'void this.root;',
    suite: 'src/adapters/sqlite/global-source-directory.test.ts',
    testNamePattern: "rejects a replaced '?root'? by '?directory'? at '?after-prepare'? before accepting any Source",
  },
  {
    name: 'directory acceptance rechecks each pinned ancestor after preparation',
    target: 'apps/core/src/modules/source-evidence/source-directory-scan-anchor.ts',
    search: "if (current.kind !== 'DIRECTORY' || String(current.dev) !== node.dev || String(current.ino) !== node.ino) return false;",
    replacement: 'if (false) return false;',
    suite: 'src/adapters/sqlite/global-source-directory.test.ts',
    testNamePattern: "rejects a replaced '?ancestor'? by '?directory'? at '?after-prepare'? before accepting any Source",
  },
  {
    name: 'directory missing deletion rechecks its observed ancestry after the directory witness',
    target: 'apps/core/src/modules/source-evidence/source-directory-scan-reconcile.ts',
    search: 'anchor.assertMissingPathNotReappeared(missing.relativePath);',
    replacement: 'anchor.parent(anchor.root);',
    suite: 'src/adapters/sqlite/global-source-directory-reappearance.test.ts',
    testNamePattern: 'preserves a missing Source when its ancestor is replaced after the directory witness',
  },
  {
    name: 'directory move publication retains the ancestor identity fence',
    target: 'apps/core/src/modules/source-evidence/source-directory-scan-reconcile.ts',
    search: 'if (!stableFile(anchor, move.file)) {',
    replacement: 'if (false) {',
    suite: 'src/adapters/sqlite/global-source-directory.test.ts',
    testNamePattern: 'does not publish a move through a replaced ancestor even when the file inode is unchanged',
  },
];
