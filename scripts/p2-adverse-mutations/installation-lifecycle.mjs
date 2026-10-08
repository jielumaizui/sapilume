export const mutations = [
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows Codex repair retains the official installer rollback input',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: 'before.pluginRegistered && !this.platformPolicy.inspectCompletePluginCache',
          replacement: 'before.pluginRegistered',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'routes a verified Windows .* cache to the original CLI cleanup owner',
        },
        {
          name: 'Windows Codex restores configuration through its public owner',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: 'await this.restoreConfiguration!(codexHome, configuration);',
          replacement: 'void configuration;',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'routes a verified Windows .* cache to the original CLI cleanup owner',
        },
        {
          name: 'Windows Codex resumes an interrupted owned cache restoration',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: 'const current = this.pluginProbe(codexHome).capturePluginState(true);',
          replacement: 'const current = this.pluginProbe(codexHome).capturePluginState();',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'routes a verified Windows older cache to the original CLI cleanup owner',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows Codex registered marketplace remains addressable during restoration',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: 'this.removeRenderedMarketplace(root, registered && index === 0);',
          replacement: 'this.removeRenderedMarketplace(root);',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'preserves an existing same-root Windows marketplace registration',
        },
        {
          name: 'Windows Codex restores the original marketplace file subset',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: 'if ((artifact.files & (1 << fileIndex)) !== 0) createUtf8RegularFileIfMissingOrExact(file.path, file.content);',
          replacement: 'createUtf8RegularFileIfMissingOrExact(file.path, file.content);',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'classifies and removes an unregistered Windows marketplace',
        },
        {
          name: 'Windows Codex restores a moved directory after publication reports failure',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: '        secureNativeFiles.publishWindowsDirectoryIfIdentity(destination, source, root.dev, root.ino, parent.dev, parent.ino);',
          replacement: '',
          suite: 'src/adapters/codex/codex-plugin-installer-windows-publication.test.ts',
          testNamePattern: 'restores the original Windows render when publication reports failure|preserves both trees when Windows publication rollback',
        },
        {
          name: 'Windows Codex render publication uses the inspected directory identity',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: '      secureNativeFiles.publishWindowsDirectoryIfIdentity(source, destination, root.dev, root.ino, parent.dev, parent.ino);',
          replacement: '      renameSync(source, destination);',
          suite: 'src/adapters/codex/codex-plugin-installer-windows-publication.test.ts',
          testNamePattern: 'rejects a Windows render source replaced after ownership inspection',
        },
        {
          name: 'Windows Claude removal distinguishes unchanged null from an owned group removal',
          target: 'apps/core/src/adapters/claude-code/claude-code-hook-installer.ts',
          search: "      if (process.platform === 'win32' && repaired === entry) return [entry];",
          replacement: '',
          suite: 'src/adapters/claude-code/claude-code-hook-installer.test.ts',
          testNamePattern: 'retains unrelated null entries during Windows hook install, restore, and removal',
        },
        {
          name: 'Windows Claude prestate preserves unchanged null in foreign positions',
          target: 'apps/core/src/adapters/claude-code/claude-code-hook-installer.ts',
          search: 'if (retained !== null || retained === value) foreign.push(retained);',
          replacement: 'if (retained !== null) foreign.push(retained);',
          suite: 'src/adapters/claude-code/claude-code-hook-installer.test.ts',
          testNamePattern: 'retains unrelated null entries during Windows hook install, restore, and removal',
        },
        {
          name: 'Windows Codex owned partial cache is not absent',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: "observed.mcpServerConfigured && observed.definitionDigest !== null) return 'PARTIAL_CONFLICT';",
          replacement: "observed.mcpServerConfigured && observed.definitionDigest !== null) return 'ABSENT';",
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'routes a verified Windows .* cache to the original CLI cleanup owner',
        },
        {
          name: 'Windows Claude settings absence comes from the no-follow owner',
          target: 'apps/core/src/adapters/claude-code/claude-code-hook-probe.ts',
          search: "process.platform !== 'win32' && !existsSync(settingsPath)",
          replacement: '!existsSync(settingsPath)',
          suite: 'src/adapters/claude-code/claude-code-hook-installer.test.ts',
          testNamePattern: 'rejects a dangling Windows settings junction instead of reporting absent hooks',
        },
        {
          name: 'Windows Claude missing profile is a nonmutating absent observation',
          target: 'apps/core/src/adapters/claude-code/claude-code-hook-probe.ts',
          search: "if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'ENOENT')",
          replacement: 'if (false)',
          suite: 'src/composition/production-lifecycle-external-effects.test.ts',
          testNamePattern: 'rolls back newly registered Windows Claude hooks while preserving shared profile content',
        },
        {
          name: 'Windows Claude restoration checks its conditional-write snapshot',
          target: 'apps/core/src/adapters/claude-code/claude-code-hook-installer.ts',
          search: "claudeCodeHookOwnership(current['hooks'], this.expectation) !== 'EXACT'",
          replacement: "await this.queryHooks() !== 'EXACT'",
          suite: 'src/adapters/claude-code/claude-code-hook-installer.test.ts',
          testNamePattern: 'checks the same Windows settings bytes used for conditional restoration',
        },
        {
          name: 'Windows Claude rollback restores the persisted hook structure',
          target: 'apps/core/src/adapters/claude-code/claude-code-hook-installer.ts',
          search: '    this.settingsFiles.replace(settingsPath, content, `${formatJson(next, (detail) => new ClaudeCodeHookInstallFailed(detail))}\\n`);',
          replacement: '    this.removeHooks();',
          suite: 'src/adapters/claude-code/claude-code-hook-installer.test.ts',
          testNamePattern: 'restores Windows hook positions, duplicates and empty events',
        },
        {
          name: 'Windows Claude prestate excludes foreign hook content',
          target: 'apps/core/src/adapters/claude-code/claude-code-hook-installer.ts',
          search: "return { present: entries !== undefined, foreignDigest: createHash('sha256').update(canonicalJson(foreign)).digest('hex'), groups };",
          replacement:
            "return { present: entries !== undefined, foreignDigest: createHash('sha256').update(canonicalJson(foreign)).digest('hex'), groups, foreign };",
          suite: 'src/adapters/claude-code/claude-code-hook-installer.test.ts',
          testNamePattern: 'restores Windows hook positions, duplicates and empty events',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows Codex marketplace parsing recognizes complete TOML table syntax',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search: "marketplaceSection = readWindowsTomlSection(document, 'marketplaces', CODEX_MARKETPLACE_NAME);",
          replacement: 'marketplaceSection = readTomlSection(configContent, `marketplaces.${CODEX_MARKETPLACE_NAME}`);',
          suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
          testNamePattern: 'reads equivalent Windows registration tables',
        },
        {
          name: 'Windows Codex local registration excludes foreign fields and sources',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search: "        throw new CodexProfileLeafInvalid('MARKETPLACE_REGISTRATION_CONFLICT');",
          replacement: '        void 0;',
          suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
          testNamePattern: 'rejects an extra Windows local marketplace registration field|rejects a Windows marketplace registration with source',
        },
        {
          name: 'Windows Codex snapshot absence does not hide an ancestor junction',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search: '        assertNonSymlinkDirectory(marketplaceCache);',
          replacement: '',
          suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
          testNamePattern: 'rejects a Windows marketplace snapshot ancestor junction',
        },
        {
          name: 'Windows local Codex marketplace never acquires a CLI-managed snapshot',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search: "        throw new CodexProfileLeafInvalid('UNEXPECTED_LOCAL_MARKETPLACE_SNAPSHOT');",
          replacement: '        void 0;',
          suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
          testNamePattern: 'rejects a CLI-managed Windows marketplace snapshot',
        },
        {
          name: 'Windows Codex existing unregistered marketplace is not absent',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: "if (!observed.marketplaceRegistered && [target, staging, previous].every(({ directories }) => directories.length === 0)) return 'ABSENT';",
          replacement: "if (!observed.marketplaceRegistered) return 'ABSENT';",
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'classifies and removes an unregistered Windows marketplace',
        },
        {
          name: 'Windows Codex cleanup includes orphan render artifacts',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: '  async removeMarketplace(codexHome: string, marketplaceDir: string): Promise<void> {',
          replacement: '  async removeMarketplace(codexHome: string, marketplaceDir: string): Promise<void> { if (!existsSync(marketplaceDir)) return;',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'classifies and removes an unregistered Windows marketplace',
        },
        {
          name: 'Windows Codex validates every render artifact before the first deletion',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search:
            '  async removeMarketplace(codexHome: string, marketplaceDir: string): Promise<void> {\n    const before = await this.pluginProbe(codexHome).probeCodexPlugin();\n    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);\n    if (this.platformPolicy.verifyMarketplaceTreeOwnership) {\n      for (const path of marketplaceRenderArtifactPaths(marketplaceDir)) this.assertRenderedMarketplace(path, true);',
          replacement:
            '  async removeMarketplace(codexHome: string, marketplaceDir: string): Promise<void> {\n    const before = await this.pluginProbe(codexHome).probeCodexPlugin();\n    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);\n    if (this.platformPolicy.verifyMarketplaceTreeOwnership) {',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'preserves Windows foreign render content',
        },
        {
          name: 'Windows Codex preserves an already owned marketplace registration',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: '      if (this.platformPolicy.verifyMarketplaceTreeOwnership) return;',
          replacement: '',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'preserves an existing same-root Windows marketplace registration',
        },
        {
          name: 'Windows Codex refuses another marketplace source before rendering',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: "        throw new CodexPluginInstallFailed('refusing to replace a marketplace registered from another root');",
          replacement: '        void 0;',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'rejects a foreign Windows marketplace before',
        },
        {
          name: 'Windows Codex invalid cache definitions stop native mutations',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search:
            "error: definition.error ?? (this.platformPolicy.inspectCompletePluginCache && cachedVersion !== null && !definition.valid\n        ? 'CODEX_PROFILE_LEAF_INVALID:INVALID_PLUGIN_CACHE_DEFINITION'\n        : null),",
          replacement: 'error: definition.error,',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'rejects foreign Windows cache manifest before',
        },
        {
          name: 'Windows Codex observation uses the installed template asset',
          target: 'apps/core/src/composition/agent-adapter-stack.ts',
          search: "templatesDir: managed?.assets['codex-marketplace'] ?? layout?.templatesDir ?? codexPluginTemplatesDir,",
          replacement: 'templatesDir: layout?.templatesDir ?? codexPluginTemplatesDir,',
          suite: 'src/composition/root-agent-adapter-composition.test.ts',
          testNamePattern: 'uses the managed layout through the default Codex',
        },
        {
          name: 'Windows Codex cache manifest matches the complete installation template',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search:
            "manifestValid = (allowMissing && manifestFile.content === null) ||\n        isDeepStrictEqual(manifest, JSON.parse(readCodexPluginTemplate('plugin.json', layout, platformPolicy)));",
          replacement: 'manifestValid = true;',
          suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
          testNamePattern: 'rejects a changed Windows manifest',
        },
        {
          name: 'Windows Codex cleanup binds file removal to the observed parent',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: '        if (expectedParent !== undefined) removeUtf8RegularFileIfMissingOrExact(path, content, expectedParent);',
          replacement: '        if (expectedParent !== undefined) removeUtf8RegularFileIfMissingOrExact(path, content);',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'preserves identical files in a replaced Windows cleanup parent',
        },
        {
          name: 'Windows Codex cleanup never recursively removes a late foreign file',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search:
            '        secureNativeFiles.removeWindowsDirectoryIfIdentity(directory.path, directory.dev, directory.ino, expectedParent.dev, expectedParent.ino);',
          replacement: '        rmSync(directory.path, { recursive: true, force: true });',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'preserves a late foreign file during Windows previous-tree cleanup',
        },
        {
          name: 'Windows Codex failed render rechecks staging ownership before cleanup',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: '    const { directories } = this.assertRenderedMarketplace(root, true);',
          replacement: '    const directories: readonly NativeDirectoryIdentity[] = [];',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'preserves an external directory when a Windows render parent',
        },
        {
          name: 'Windows Codex render does not clean staging it failed to create',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: '      if (this.platformPolicy.verifyMarketplaceTreeOwnership && !stagingCreated) throw error;',
          replacement: '',
          suite: 'src/adapters/codex/codex-plugin-installer-windows-publication.test.ts',
          testNamePattern: 'preserves a Windows staging directory acquired by another writer',
        },
        {
          name: 'Windows Codex cache definitions reject unexpected files and directories',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search: "            throw new CodexProfileLeafInvalid('UNRECOGNIZED_PLUGIN_DEFINITION_ENTRY');",
          replacement: '            void 0;',
          suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
          testNamePattern: 'rejects extra Windows cache',
        },
        {
          name: 'Windows Codex cache observation checks retained versions',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search: '      for (const version of cache.versions.slice(0, -1)) {',
          replacement: '      for (const version of cache.versions.slice(0, 0)) {',
          suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
          testNamePattern: 'checks retained Windows cache versions',
        },
        {
          name: 'Windows Codex observation retains orphan cache definition facts',
          target: 'apps/core/src/adapters/codex/codex-plugin-probe.ts',
          search: '    const exposeCacheDefinition = pluginRegistered || this.platformPolicy.inspectCompletePluginCache;',
          replacement: '    const exposeCacheDefinition = pluginRegistered;',
          suite: 'src/adapters/codex/codex-plugin-probe.test.ts',
          testNamePattern: 'retains Windows orphan cache definition',
        },
        {
          name: 'Windows Codex render rejects foreign intermediate directory contents',
          target: 'apps/core/src/adapters/codex/codex-plugin-installer.ts',
          search: '      for (const path of marketplaceRenderArtifactPaths(targetDir)) this.assertRenderedMarketplace(path, true);',
          replacement: '      void targetDir;',
          suite: 'src/adapters/codex/codex-plugin-installer.test.ts',
          testNamePattern: 'preserves Windows foreign render content',
        },
        {
          name: 'Windows coordinator resumes the frozen INSTALL effect plan',
          target: 'apps/core/src/composition/installation-lifecycle-coordinator.ts',
          search: "        await this.dependencies.externalEffects.applyPreparedPlan(effectApplyPlan, context, 'RESUME');",
          replacement: '        await this.dependencies.externalEffects.applyPreparedPlan(effectApplyPlan, context);',
          suite: 'src/composition/installation-lifecycle-coordinator.test.ts',
          testNamePattern: 'reinstall from QUARANTINE_READY',
        },
        {
          name: 'Windows INSTALL recovery rejects old registrations without absence evidence',
          target: 'apps/core/src/composition/lifecycle-install-artifact.ts',
          search: "          throw invalid('legacy external effect registration has no persisted absence evidence');",
          replacement: '          void 0;',
          suite: 'src/composition/lifecycle-external-effects.test.ts',
          testNamePattern: 'requires bound durable absence evidence',
        },
        {
          name: 'production install resumes rollback finalization for a rolled-back reinstall',
          target: 'apps/core/src/composition/production-installation-lifecycle.ts',
          search: "        current.launcherControl.operationControl?.status === 'ROLLED_BACK' ||",
          replacement: '',
          suite: 'src/composition/installation-lifecycle-coordinator.test.ts',
          testNamePattern: 'finishes a rolled-back',
        },
        {
          name: 'Windows OpenClaw rollback deletes files that existed before repair',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-installer.ts',
          search: '          this.files.restorePluginRootState(rootBefore);',
          replacement: '          this.removePluginRoot();',
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'repairs public-config owned file subset',
        },
        {
          name: 'Windows OpenClaw cleanup omits whole-file-set ownership preflight',
          target: 'apps/core/src/adapters/openclaw/openclaw-plugin-root-installer.ts',
          search: '      if (current !== content) throw new OpenClawPluginInstallFailed(`plugin file is not Sapilume-owned: ${path}`);',
          replacement: '',
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'preserves all files when public-config file',
        },
        {
          name: 'Windows INSTALL rollback restores the journaled native prestate',
          target: 'apps/core/src/composition/installation-lifecycle-install-rollback.ts',
          search: '      await this.dependencies.externalEffects.rollbackPreparedPlan(decodeInstallExternalEffectApplyPlan(actions), context);',
          replacement:
            "      await this.dependencies.externalEffects.rollbackPreparedPlan(decodeInstallExternalEffectApplyPlan(actions).filter(({ disposition }) => disposition !== 'REPLACE'), context);",
          suite: 'src/composition/installation-lifecycle-external-effect-rollback.test.ts',
          testNamePattern: 'recovers a synthetic native prestate',
        },
        {
          name: 'Windows Hermes rollback preserves the original file presence mask',
          target: 'apps/core/src/adapters/hermes/hermes-plugin-installer.ts',
          search: '    const mask = Number(match[1]);',
          replacement: '    const mask = 0;',
          suite: 'src/adapters/hermes/hermes-plugin-installer.test.ts',
          testNamePattern: 'restores serialized native prestate',
        },
        {
          name: 'Windows OpenClaw lifecycle restores preexisting root files instead of deleting them',
          target: 'apps/core/src/composition/production-lifecycle-external-effects.ts',
          search: '          restoreState: async (beforeState: string) => adapter.restorePluginRootState(JSON.parse(beforeState)),',
          replacement: '          restoreState: async (_beforeState: string) => adapter.removePluginRoot(),',
          suite: 'src/composition/production-lifecycle-external-effects.test.ts',
          testNamePattern: 'restores the original OpenClaw file subset',
        },
        {
          name: 'Windows OpenClaw cleanup retains unselected configuration residue',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-installer.ts',
          search: "    return this.registrationResidue(state).length > 0 ? 'PARTIAL_CONFLICT' : 'ABSENT';",
          replacement: "    return state.registered || state.hooks !== null ? 'PARTIAL_CONFLICT' : 'ABSENT';",
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'retains configuration residue when inspect reports no plugin',
        },
        {
          name: 'Windows OpenClaw cleanup invokes its native owner for policy-only residue',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-installer.ts',
          search: "    if (this.registrationResidue(before).length > 0) await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);",
          replacement:
            "    if (before.registered || before.installRecord !== null || before.entryPresent) await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);",
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'uses public uninstall to clear policy-only',
        },
        {
          name: 'Windows OpenClaw uninstall preserves foreign channel configuration',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-installer.ts',
          search: '    if (before.installRecord !== null) await this.assertNoForeignChannelConfiguration();',
          replacement: '',
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: "protects foreign channel configuration before 'remove'",
        },
        {
          name: 'Windows OpenClaw observes the install index even when config is absent',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-observation.ts',
          search: "  const installRecord = registryInstallRecord(await command(['plugins', 'registry', '--json']), root, options.environment ?? process.env);",
          replacement: '  const installRecord = null;',
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'cleans an orphan install record',
        },
        {
          name: 'Windows OpenClaw does not reinstall an existing record when files are missing',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-installer.ts',
          search: '      if (before.registered || before.installRecord !== null) {',
          replacement: '      if (before.registered) {',
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'preserves an existing install record while repairing file subset',
        },
        {
          name: 'Windows OpenClaw does not treat unreadable registry storage as absence',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-observation.ts',
          search: "      throw new Error('OpenClaw missing registry cannot prove absence while its state storage exists');",
          replacement: '      return null;',
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'requires storage absence before accepting a missing registry',
        },
        {
          name: 'Windows OpenClaw rejects a retained index row hidden by the public missing result',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-observation.ts',
          search: "          throw new Error('OpenClaw missing registry cannot prove absence while its index row exists');",
          replacement: '          void 0;',
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'distinguishes an absent index row using the existing readonly SQLite adapter',
        },
        {
          name: 'Windows OpenClaw rollback restores the original entry after public uninstall',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-installer.ts',
          search: "      else await this.requireSuccess(['config', 'set', entryPath, JSON.stringify(savedEntry), '--strict-json']);",
          replacement: '      else void savedEntry;',
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'restores the preexisting entry after a failed public-config repair',
        },
        {
          name: 'Windows OpenClaw preserves the original failure and rollback failure causes',
          target: 'apps/core/src/adapters/openclaw/openclaw-public-config-plugin-installer.ts',
          search: "          new AggregateError([error, ...rollbackFailures], 'installation failed and created objects could not be rolled back'),",
          replacement:
            "          new AggregateError([error, ...rollbackFailures], 'installation failed and created objects could not be rolled back').message,",
          suite: 'src/adapters/openclaw/openclaw-public-config-plugin-installer.test.ts',
          testNamePattern: 'preserves both failures and restores files',
        },
      ]
    : []),
  {
    name: 'lifecycle store authenticates its exact payload bytes',
    target: 'apps/core/src/composition/installation-lifecycle-store.ts',
    search: "  if (sha256(payloadBytes) !== parsed.data.payloadSha256) throw invalid('payload digest does not match exact SCJ1 bytes');",
    replacement: "  if (false) throw invalid('payload digest does not match exact SCJ1 bytes');",
    suite: 'src/composition/installation-lifecycle-store.test.ts',
    expectedFailureTestPattern: 'rejects unknown fields, digest drift, noncanonical bytes and skipped revisions',
  },
  {
    name: 'lifecycle store rejects a stale CAS revision',
    target: 'apps/core/src/composition/installation-lifecycle-store.ts',
    search: `  compareAndSwap(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: CurrentInstallationLifecyclePayload) => unknown,
  ): CurrentInstallationLifecyclePayload {
    this.requireBaton(baton);
    const current = this.read();
    if (current === null || current.launcherControl.storeRevision !== expectedRevision) {`,
    replacement: `  compareAndSwap(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: CurrentInstallationLifecyclePayload) => unknown,
  ): CurrentInstallationLifecyclePayload {
    this.requireBaton(baton);
    const current = this.read();
    if (current === null || false) {`,
    suite: 'src/composition/installation-lifecycle-store.test.ts',
    expectedFailureTestPattern: 'publishes one exact SCJ1 envelope and performs revision CAS through the same owner',
  },
  {
    name: 'lifecycle store advances a CAS exactly once',
    target: 'apps/core/src/composition/installation-lifecycle-store.ts',
    search: "    if (next.launcherControl.storeRevision !== expectedRevision + 1) throw invalid('CAS must advance store revision exactly once');",
    replacement: "    if (next.launcherControl.storeRevision < expectedRevision) throw invalid('CAS must advance store revision exactly once');",
    suite: 'src/composition/installation-lifecycle-store.test.ts',
    expectedFailureTestPattern: 'rejects unknown fields, digest drift, noncanonical bytes and skipped revisions',
  },
  {
    name: 'stable launcher cannot bypass a closed application barrier',
    target: 'apps/core/src/composition/stable-launcher-store.ts',
    search: "      : { action: 'BARRIER_CLOSED_NO_ACTIVATION' };",
    replacement: "      : { action: 'START_ACTIVE', pair: state.activePair };",
    suite: 'src/composition/stable-launcher-store.test.ts',
    expectedFailureTestPattern: 'does not start retained data or a closed normal pair',
  },
  {
    name: 'public CLI cannot restore the legacy unmanaged serve entrypoint',
    target: 'apps/core/src/main.ts',
    search: "  const commands = ['open', 'doctor', 'restore', 'install', 'repair', 'uninstall', 'reset'] as const;",
    replacement: "  const commands = ['serve', 'open', 'doctor', 'restore', 'install', 'repair', 'uninstall', 'reset'] as const;",
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    expectedFailureTestPattern: 'routes production startup and every bridge through the lifecycle control root',
  },
  {
    name: 'managed Agent bridges discover runtime only from lifecycle control',
    target: 'apps/core/src/composition/install-layout.ts',
    search: "dataDir: join(layout.controlRoot, 'runtime')",
    replacement: 'dataDir: layout.dataDir',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    expectedFailureTestPattern: 'routes production startup and every bridge through the lifecycle control root',
  },
  {
    name: 'Windows bridge default runtime root is lifecycle-owned',
    target: 'packages/agent-connector-bridge/src/core-client.ts',
    search: "    return win32.join(base, 'Sapilume', 'control', 'runtime');",
    replacement: "    return win32.join(base, 'Sapilume');",
    suite: 'src/core-client.windows-credential.test.ts',
    expectedFailureTestPattern: 'uses the native platform data root instead of a macOS path on Windows',
    package: '@sapilume/agent-connector-bridge',
  },
  {
    name: 'offline restore shares the lifecycle arbitration owner',
    target: 'apps/core/src/composition/offline-restore.ts',
    search: "import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';",
    replacement: "import { acquireInstallationLifecycleLock as acquireCoreInstanceLock } from './installation-lifecycle-lock.js';",
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    expectedFailureTestPattern: 'routes production startup and every bridge through the lifecycle control root',
  },
  {
    name: 'Codex binding account follows stable installation identity',
    target: 'apps/codex-connector/src/mcp-main.ts',
    search: 'readConnectorRuntimeDescriptor(dataDir).installationId',
    replacement: 'dataDir',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    expectedFailureTestPattern: 'routes production startup and every bridge through the lifecycle control root',
  },
  {
    name: 'application admission lease survives the complete onSend chain',
    target: 'apps/core/src/adapters/loopback-http/application-admission.ts',
    search: "  input.app.addHook('onResponse', async (request) => {",
    replacement:
      "  input.app.addHook('onSend', async (request, _reply, payload) => {\n    release(request);\n    return payload;\n  });\n  input.app.addHook('onResponse', async (request) => {",
    suite: 'src/adapters/loopback-http/application-admission.test.ts',
    expectedFailureTestPattern: 'holds the request lease through every onSend hook and releases it after the response',
  },
  {
    name: 'INSTALL source state has one action-plan owner',
    target: 'apps/core/src/composition/lifecycle-install-artifact.ts',
    search: '      installMode: input.installMode,\n      targetPair: input.prepared.pair,',
    replacement: '      installMode: input.installMode,\n      sourceStateRef: input.sourceStateRef,\n      targetPair: input.prepared.pair,',
    suite: 'src/composition/installation-lifecycle-coordinator.test.ts',
    expectedFailureTestPattern:
      'runs fresh install through one artifact, target attestation and terminal CAS|^(?:installation lifecycle coordi' +
      'nator rolls a fresh target hard crash back through its exact cleanup artifact|installation lifecycle coordinat' +
      'or rolls a retained reinstall hard crash back without deleting retained data or stable control assets|installa' +
      'tion lifecycle coordinator finishes a rolled-back retained reinstall through production install after before-a' +
      'rtifact-cleanup|installation lifecycle coordinator finishes a rolled-back retained reinstall through productio' +
      'n install after after-artifact-cleanup|installation lifecycle coordinator finishes a rolled-back fresh reinsta' +
      'll through production install after before-artifact-cleanup|installation lifecycle coordinator finishes a roll' +
      'ed-back fresh reinstall through production install after after-artifact-cleanup|installation lifecycle coordin' +
      'ator resumes a retained reinstall from QUARANTINE_READY after the effect prefix|installation lifecycle coordin' +
      'ator resumes a retained reinstall from QUARANTINE_READY after the credential-0 prefix|installation lifecycle c' +
      'oordinator resumes a retained reinstall from QUARANTINE_READY after the credential-1 prefix|installation lifec' +
      'ycle coordinator resumes a fresh reinstall from QUARANTINE_READY after the effect prefix|installation lifecycl' +
      'e coordinator resumes a fresh reinstall from QUARANTINE_READY after the credential-0 prefix|installation lifec' +
      'ycle coordinator resumes a fresh reinstall from QUARANTINE_READY after the credential-1 prefix|installation li' +
      'fecycle coordinator reinstalls an exact service definition when registration vanished after bootstrap failed|i' +
      'nstallation lifecycle coordinator resumes fresh materialization from the durable PREPARING identities after a ' +
      'process crash|installation lifecycle coordinator resumes retained materialization without replacing its data g' +
      'eneration|installation lifecycle coordinator resumes retained uninstall after the DB revocation transaction co' +
      'mmits|installation lifecycle coordinator resumes retained uninstall when the service vanished before its phase' +
      ' CAS|installation lifecycle coordinator finalizes retained uninstall without rereading a partially cleaned ope' +
      'ration artifact|installation lifecycle coordinator retains only the bound data generation after transactional ' +
      'revocation and exact cleanup|installation lifecycle coordinator deletes only the digest-authorized retained da' +
      'ta generation and can reinstall fresh|installation lifecycle coordinator rejects delete-data authorization whe' +
      'n retained bytes change after planning|installation lifecycle coordinator resumes an authorized deletion when ' +
      'the data root vanished before its phase CAS|installation lifecycle coordinator persists the authorized remaini' +
      'ng suffix and resumes delete-data after one unlink|installation lifecycle coordinator rolls a fresh reinstall ' +
      'hard crash back to the exact deleted-data state)$',
  },
  {
    name: 'UNINSTALL retained state has one action-plan owner',
    target: 'apps/core/src/composition/installation-lifecycle-retained-uninstall.ts',
    search: "      schema: 'UNINSTALL_FACTS_V1', operationId: operation.operationId, uninstallMode: 'RETAIN_DATA',\n      deletionPlanRef:",
    replacement:
      "      schema: 'UNINSTALL_FACTS_V1', operationId: operation.operationId, uninstallMode: 'RETAIN_DATA',\n      retainedSnapshot: retainedState,\n      deletionPlanRef:",
    suite: 'src/composition/installation-lifecycle-coordinator.test.ts',
    expectedFailureTestPattern:
      'retains only the bound data generation after transactional revocation and exact cleanup|^(?:installation lifec' +
      'ycle coordinator rolls a retained reinstall hard crash back without deleting retained data or stable control a' +
      'ssets|installation lifecycle coordinator finishes a rolled-back retained reinstall through production install ' +
      'after before-artifact-cleanup|installation lifecycle coordinator finishes a rolled-back retained reinstall thr' +
      'ough production install after after-artifact-cleanup|installation lifecycle coordinator finishes a rolled-back' +
      ' fresh reinstall through production install after before-artifact-cleanup|installation lifecycle coordinator f' +
      'inishes a rolled-back fresh reinstall through production install after after-artifact-cleanup|installation lif' +
      'ecycle coordinator resumes a retained reinstall from QUARANTINE_READY after the effect prefix|installation lif' +
      'ecycle coordinator resumes a retained reinstall from QUARANTINE_READY after the credential-0 prefix|installati' +
      'on lifecycle coordinator resumes a retained reinstall from QUARANTINE_READY after the credential-1 prefix|inst' +
      'allation lifecycle coordinator resumes a fresh reinstall from QUARANTINE_READY after the effect prefix|install' +
      'ation lifecycle coordinator resumes a fresh reinstall from QUARANTINE_READY after the credential-0 prefix|inst' +
      'allation lifecycle coordinator resumes a fresh reinstall from QUARANTINE_READY after the credential-1 prefix|i' +
      'nstallation lifecycle coordinator resumes retained materialization without replacing its data generation|insta' +
      'llation lifecycle coordinator resumes retained uninstall after the DB revocation transaction commits|installat' +
      'ion lifecycle coordinator resumes retained uninstall when the service vanished before its phase CAS|installati' +
      'on lifecycle coordinator finalizes retained uninstall without rereading a partially cleaned operation artifact' +
      '|installation lifecycle coordinator deletes only the digest-authorized retained data generation and can reinst' +
      'all fresh|installation lifecycle coordinator rejects delete-data authorization when retained bytes change afte' +
      'r planning|installation lifecycle coordinator resumes an authorized deletion when the data root vanished befor' +
      'e its phase CAS|installation lifecycle coordinator persists the authorized remaining suffix and resumes delete' +
      '-data after one unlink|installation lifecycle coordinator rolls a fresh reinstall hard crash back to the exact' +
      ' deleted-data state)$',
  },
  {
    name: 'INSTALL recovery does not reapply a completed native effect',
    target: 'apps/core/src/composition/lifecycle-external-effects.ts',
    search: "        if (mode === 'RESUME' && (await this.cleanupState(owner, effect, context)) === 'EXACT') {",
    replacement: '        if (false) {',
    suite: 'src/composition/lifecycle-external-effects.test.ts',
    testNamePattern: 'does not reapply an already exact effect when resuming a prepared registration',
  },
  {
    name: 'interrupted install restores a missing native service registration',
    target: 'apps/core/src/composition/installation-lifecycle-coordinator.ts',
    search: '    else if (await this.dependencies.launcher.isLoaded()) await this.dependencies.launcher.kickstart();',
    replacement: '    else if (true) await this.dependencies.launcher.kickstart();',
    suite: 'src/composition/installation-lifecycle-coordinator.test.ts',
    expectedFailureTestPattern: 'reinstalls an exact service definition when registration vanished after bootstrap failed',
  },
  {
    name: 'install artifact preserves pre-existing external effects',
    target: 'apps/core/src/composition/installation-lifecycle-coordinator.ts',
    search: '    const effectApplyPlan = await this.dependencies.externalEffects.prepareApply(plannedEffects, context);',
    replacement: "    const effectApplyPlan = plannedEffects.map((effect) => ({ effect, disposition: 'REGISTER' as const }));",
    suite: 'src/composition/installation-lifecycle-external-effect-rollback.test.ts',
    expectedFailureTestPattern:
      'persists REGISTER/PRESERVE ownership and never removes the preserved effect|^(?:installation lifecycle externa' +
      'l-effect rollback recovers a synthetic native prestate from the published INSTALL artifact with a new coordina' +
      'tor)$',
  },
  {
    name: 'external effect apply failure reverse-cleans its acquired prefix',
    target: 'apps/core/src/composition/lifecycle-external-effects.ts',
    search: `        const cleanupFailures = [
          ...observationFailures,
          ...(await (process.platform === 'win32' ? this.rollbackEntries(affected, context) : this.removeAll(created, context))),
        ];`,
    replacement: '        const cleanupFailures: readonly unknown[] = [];',
    suite: 'src/composition/lifecycle-external-effects.test.ts',
    expectedFailureTestPattern:
      'reports and reverse-cleans the exact acquired prefix for ordinal|^(?:lifecycle external effect registry restor' +
      'es a replaced prestate through decoded actions after apply failure and later rollback|lifecycle external effec' +
      't registry preserves an unobservable failed effect without calling it created|lifecycle external effect regist' +
      'ry preserves pre-existing exact effects while continuing cleanup after a later foreign mismatch|lifecycle exte' +
      'rnal effect registry rolls back a resumed completed registration after a later failure while preserving origin' +
      'al exact effects)$',
  },
  {
    name: 'external effect registry retains an unresolved native CLI settlement',
    target: 'apps/core/src/composition/lifecycle-external-effects.ts',
    search: '        if (settlement !== null) {',
    replacement: '        if (false) {',
    suite: 'src/composition/lifecycle-external-effects.test.ts',
    testNamePattern: 'blocks observation and rollback until an unresolved CLI mutation reports its exact late settlement',
  },
  ...(process.platform === 'win32'
    ? [
        {
          name: 'external effect cleanup attempts every acquired owner',
          target: 'apps/core/src/composition/lifecycle-external-effects.ts',
          search: `          await owner.restoreState(effect, entry.beforeState, context);
          if ((await owner.captureState(effect, context)) !== entry.beforeState) throw invalid(\`\${effect.kind} prestate was not restored\`);
        } else if (entry.disposition !== 'PRESERVE') throw invalid('prepared effect disposition is invalid');
      } catch (error) {
        failures.push(error);
      }`,
          replacement: `          await owner.restoreState(effect, entry.beforeState, context);
          if ((await owner.captureState(effect, context)) !== entry.beforeState) throw invalid(\`\${effect.kind} prestate was not restored\`);
        } else if (entry.disposition !== 'PRESERVE') throw invalid('prepared effect disposition is invalid');
      } catch (error) {
        throw error;
      }`,
          suite: 'src/composition/lifecycle-external-effects.test.ts',
          expectedFailureTestPattern:
            'reports and reverse-cleans the exact acquired prefix for ordinal|preserves pre-existing exact effects while co' +
            'ntinuing cleanup after a later foreign mismatch',
        },
      ]
    : []),
  {
    name: 'install rollback never removes preserved external effects',
    target: 'apps/core/src/composition/installation-lifecycle-install-rollback.ts',
    search: '      await this.dependencies.externalEffects.rollbackPreparedPlan(decodeInstallExternalEffectApplyPlan(actions), context);',
    replacement: '      await this.dependencies.externalEffects.remove(decodeInstallExternalEffectApplyPlan(actions).map(({ effect }) => effect), context);',
    suite: 'src/composition/installation-lifecycle-external-effect-rollback.test.ts',
    expectedFailureTestPattern:
      'persists REGISTER/PRESERVE ownership and never removes the preserved effect|^(?:installation lifecycle externa' +
      'l-effect rollback recovers a synthetic native prestate from the published INSTALL artifact with a new coordina' +
      'tor)$',
  },
  {
    name: 'lifecycle focused gate cannot fall back to PATH Node',
    target: 'package.json',
    search: '"test:p2-lifecycle": "node scripts/p2-lifecycle-gate.mjs test",',
    replacement: '"test:p2-lifecycle": "pnpm --filter @sapilume/core exec vitest run",',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    expectedFailureTestPattern: 'runs every platform reliability gate through one published Node toolchain owner',
  },
  {
    name: 'lifecycle performance gate cannot fall back to PATH Node',
    target: 'package.json',
    search: '"test:performance:p2-lifecycle": "node scripts/p2-lifecycle-gate.mjs performance",',
    replacement:
      '"test:performance:p2-lifecycle": "pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts performance/p2-installation-lifecycle.test.ts",',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    expectedFailureTestPattern: 'runs every platform reliability gate through one published Node toolchain owner',
  },
  {
    name: 'portable restore focused gate cannot fall back to PATH Node',
    target: 'package.json',
    search: '"test:p2-restore": "node scripts/p2-restore-gate.mjs test",',
    replacement: '"test:p2-restore": "pnpm --filter @sapilume/core exec vitest run",',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    expectedFailureTestPattern: 'runs every platform reliability gate through one published Node toolchain owner',
  },
];
