export const mutations = [
  ...(process.platform === 'win32'
    ? [
        {
          name: 'formal directory scan drops its admitted cancellation signal',
          target: 'apps/core/src/modules/source-evidence/source-directory-scan-reconcile.ts',
          search: 'rootStats.dev, rootStats.ino, signal, context.checkpoint);',
          replacement: 'rootStats.dev, rootStats.ino, new AbortController().signal, context.checkpoint);',
          suite: 'src/adapters/sqlite/global-source-directory.test.ts',
          testNamePattern: 'preserves prior sources when formal scan enumeration reaches abort',
        },
        {
          name: 'directory enumeration ignores its absolute deadline',
          target: 'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
          search: '      if (Date.now() <= deadlineAtMs) return true;',
          replacement: '      if (true) return true;',
          suite: 'src/adapters/sqlite/global-source-directory.test.ts',
          testNamePattern: 'bounds flat scan enumeration',
        },
        {
          name: 'directory enumeration starts another I/O after its listing is obsolete',
          target: 'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
          search: [
            'page = directoryScan.page(handle);',
            '} catch {',
            'signal.throwIfAborted();',
            "gaps.push(node.relativePath || '.');",
            'return null;',
            '}',
            'if (!canContinue(node)) return null;',
            'if (page === null) break;',
            'for (const name of page) entries.push(name);',
            'await yieldToEventLoop();',
            'checkpoint();',
            'if (!canContinue(node)) return null;',
          ].join('\n'),
          replacement: [
            'page = directoryScan.page(handle);',
            '} catch {',
            'signal.throwIfAborted();',
            "gaps.push(node.relativePath || '.');",
            'return null;',
            '}',
            'if (page === null) break;',
            'for (const name of page) entries.push(name);',
            'await yieldToEventLoop();',
            'checkpoint();',
          ].join('\n'),
          suite: 'src/adapters/sqlite/global-source-directory.test.ts',
          testNamePattern: 'bounds flat scan enumeration after read completes',
        },
        {
          name: 'directory enumeration accepts a late entry stat into the frozen cut',
          target: 'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
          search: "if (!canContinue(frame.node)) break;\nif (stats.kind === 'DIRECTORY' || stats.kind === 'FILE')",
          replacement: "if (stats.kind === 'DIRECTORY' || stats.kind === 'FILE')",
          suite: 'src/adapters/sqlite/global-source-directory.test.ts',
          testNamePattern: 'bounds flat scan enumeration after entry-stat completes',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        ['settings/ConfigurationCatalogPanel', 'does not refresh history after unmount'],
        ['directory-sync/DirectorySyncPanel', 'starts no reads or observer after unmount'],
        ['conversation-history/ConversationHistoryPanel', 'does not refresh or observe a retired panel|keeps compressed preview lifetime bounded'],
      ].map(([feature, testNamePattern]) => ({
        name: `${feature} rejects command feedback after its lifetime ends`,
        target: `apps/control-center/src/features/${feature}.tsx`,
        search: '      lifetime.current = null;',
        replacement: '      void lifetime.current;',
        package: '@sapilume/control-center',
        suite: `src/features/${feature}.test.tsx`,
        testNamePattern,
      }))
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'dismiss refresh completion cannot close a replacement Inspector',
          target: 'apps/control-center/src/features/needs-attention/NeedsAttentionInspectorContent.tsx',
          search: '      await refresh();\n      if (lifetime.current !== owner) return;',
          replacement: '      await refresh();',
          package: '@sapilume/control-center',
          suite: 'src/features/needs-attention/NeedsAttentionInspectorContent.test.tsx',
          testNamePattern: 'keeps dismissal bound to its issue while waiting for refresh',
        },
        {
          name: 'portable reconciliation is cancelled with its component',
          target: 'apps/control-center/src/features/portable-archive/PortableArchivePanel.tsx',
          search: '      controller.abort();\n      lifetime.current = null;',
          replacement: '      lifetime.current = null;',
          package: '@sapilume/control-center',
          suite: 'src/features/portable-archive/PortableArchivePanel.test.tsx',
          testNamePattern: 'aborts an in-flight reconciliation',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'DataUse grant history loses cancellation on unmount',
          target: 'apps/control-center/src/features/data-use/DataUsePanel.tsx',
          search: `  useEffect(
    () => () => {
      historyRequest.current?.abort();
    },
    [],
  );`,
          replacement: '  useEffect(() => () => {}, []);',
          package: '@sapilume/control-center',
          suite: 'src/features/data-use/DataUsePanel.test.tsx',
          testNamePattern: 'aborts a pending history page on unmount',
        },
        {
          name: 'DataUse panel fails to cancel admitted directory and run reads',
          target: 'apps/control-center/src/features/data-use/DataUsePanel.tsx',
          search: 'return () => controller.abort();',
          replacement: 'return () => {};',
          package: '@sapilume/control-center',
          suite: 'src/features/data-use/DataUsePanel.test.tsx',
          testNamePattern: 'cancels pending directory and run reads',
        },
        {
          name: 'Active binding pagination consumes a late page after its signal is aborted',
          target: 'apps/control-center/src/api/directory-bindings-client.ts',
          search: '      signal?.throwIfAborted();\n      bindings.push',
          replacement: '      bindings.push',
          package: '@sapilume/control-center',
          suite: 'src/api/vertical-clients.test.ts',
          testNamePattern: 'stops active binding pagination when a late page arrives',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? ['SourcesPage', 'CognitionWorkshopPage'].map((page) => ({
        name: `${page} leaves continuous pagination running after its read owner retires`,
        target: `apps/control-center/src/pages/${page}.tsx`,
        search: '      controller.abort();\n      if (readRequest.current === controller) readRequest.current = null;',
        replacement: '      if (readRequest.current === controller) readRequest.current = null;',
        package: '@sapilume/control-center',
        suite: `src/pages/${page}.test.tsx`,
        expectedFailureTestPattern:
          page === 'SourcesPage'
            ? 'cancels the entire End pagination chain|discards locally accumulated pages when (unmount|filter) cancels a later request'
            : 'does not request another page after',
      }))
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Source End pagination omits the active read signal',
          target: 'apps/control-center/src/pages/SourcesPage.tsx',
          search: 'await sourcesClient.sources(sourceQuery(current.nextCursor), signal)',
          replacement: 'await sourcesClient.sources(sourceQuery(current.nextCursor))',
          package: '@sapilume/control-center',
          suite: 'src/pages/SourcesPage.test.tsx',
          testNamePattern: 'cancels the entire End pagination chain',
        },
        {
          name: 'Workshop End pagination omits the active read signal',
          target: 'apps/control-center/src/pages/CognitionWorkshopPage.tsx',
          search:
            '        const next = await workshopClient.cognitionOperations(\n' +
            '          {\n' +
            '            cursor: current.nextCursor,\n' +
            '            states: state || undefined,\n' +
            '          },\n' +
            '          signal,\n' +
            '        );',
          replacement:
            '        const next = await workshopClient.cognitionOperations({\n' +
            '          cursor: current.nextCursor,\n' +
            '          states: state || undefined,\n' +
            '        });',
          package: '@sapilume/control-center',
          suite: 'src/pages/CognitionWorkshopPage.test.tsx',
          testNamePattern: 'does not request another page',
        },
      ]
    : []),
  {
    name: 'Source delete preview accepts a late response after close',
    target: 'apps/control-center/src/features/sources/SourceInspectorContent.tsx',
    search: '      );\n      if (deleteDialogRequest.current !== controller || controller.signal.aborted) return;\n      setDeleteDialog({',
    replacement: '      );\n      if (false) return;\n      setDeleteDialog({',
    package: '@sapilume/control-center',
    suite: 'src/features/sources/SourceInspectorContent.test.tsx',
    testNamePattern: 'closes a pending preview and never lets its late response reopen the dialog',
  },
  {
    name: 'Source obsolete preview rejection contaminates a newer dialog',
    target: 'apps/control-center/src/features/sources/SourceInspectorContent.tsx',
    search: '      });\n    } catch (failure) {\n      if (deleteDialogRequest.current === controller && !controller.signal.aborted) {',
    replacement: '      });\n    } catch (failure) {\n      if (true) {',
    package: '@sapilume/control-center',
    suite: 'src/features/sources/SourceInspectorContent.test.tsx',
    testNamePattern: 'keeps a newer delete dialog clean when an older preview rejects after close',
  },
  {
    name: 'Source delete preview items keep running after dialog close',
    target: 'apps/control-center/src/api/sources-client.ts',
    search: '      queryOf({ afterOrdinal: input.afterOrdinal ?? -1, limit: input.limit ?? 100 }),\n      signal,',
    replacement: '      queryOf({ afterOrdinal: input.afterOrdinal ?? -1, limit: input.limit ?? 100 }),\n      undefined,',
    package: '@sapilume/control-center',
    suite: 'src/api/vertical-clients-commands.test.ts',
    testNamePattern: 'keeps path identities out of strict Source command bodies',
  },
  {
    name: 'Source delete preview drops its transport cancellation signal',
    target: 'apps/control-center/src/api/sources-client.ts',
    search: "          'POST',\n          signal,",
    replacement: "          'POST',\n          undefined,",
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds replaceable dialog, directory and configuration reads to one abortable request identity',
  },
  {
    name: 'directory path preview accepts a late response after input replacement',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search: 'if (previewRequest.current !== controller || controller.signal.aborted) return;',
    replacement: 'if (false) return;',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'aborts an obsolete path preview and ignores its late result',
  },
  {
    name: 'directory obsolete path preview rejection publishes an error',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search: 'if (previewRequest.current === controller && !controller.signal.aborted) setCommandError(() => failure);',
    replacement: 'if (true) setCommandError(() => failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'ignores an obsolete path preview rejection after the input is replaced',
  },
  {
    name: 'directory entry read accepts an older expanded binding',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search: 'if (entriesRequest.current !== controller || expandedIdRef.current !== bindingId || controller.signal.aborted) return;',
    replacement: 'if (false) return;',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'keeps entries bound to the live expansion when an older binding resolves last',
  },
  {
    name: 'directory page append survives a newer observer refresh',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      '      const response = await directoryBindingsClient.directoryBindings({ cursor }, controller.signal);\n      if (bindingsRequest.current !== controller || controller.signal.aborted) return;',
    replacement: '      const response = await directoryBindingsClient.directoryBindings({ cursor }, controller.signal);',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'drops an obsolete page append when a scan observer replaces the binding list',
  },
  {
    name: 'directory retire starts an obsolete 409 refresh after cancellation',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search: '        if (retireEpoch.current !== epoch) return;\n        try {',
    replacement: '        try {',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'does not start a stale 409 refresh after Escape closes a retired target',
  },
  {
    name: 'directory preview client drops browser cancellation',
    target: 'apps/control-center/src/api/directory-bindings-client.ts',
    search: "await this.transport.command('/api/v1/directory-bindings/preview', { rootPath }, 'POST', signal)",
    replacement: "await this.transport.command('/api/v1/directory-bindings/preview', { rootPath }, 'POST')",
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds replaceable dialog, directory and configuration reads to one abortable request identity',
  },
  {
    name: 'directory preview route drops the request cancellation signal',
    target: 'apps/core/src/adapters/loopback-http/directory-bindings-routes.ts',
    search: '        signal: requestSignal(request),',
    replacement: '        signal: undefined,',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds replaceable dialog, directory and configuration reads to one abortable request identity',
  },
  {
    name: 'directory preview canonicalizes an already cancelled root',
    target: 'apps/core/src/modules/source-evidence/source-directory-bindings.ts',
    search:
      '  async previewDirectoryBinding(input: { userId: string; rootPath: string; signal?: AbortSignal }): Promise<DirectoryBindingPreview> {\n    input.signal?.throwIfAborted();',
    replacement: '  async previewDirectoryBinding(input: { userId: string; rootPath: string; signal?: AbortSignal }): Promise<DirectoryBindingPreview> {',
    package: '@sapilume/core',
    suite: 'src/adapters/sqlite/global-source-directory.test.ts',
    testNamePattern: 'stops an obsolete directory preview before starting filesystem traversal',
  },
  {
    name: 'directory filesystem preview ignores cancellation after enumeration',
    target: 'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
    search: '          const page = directoryScan.page(handle);\n          input.signal?.throwIfAborted();',
    replacement: '          const page = directoryScan.page(handle);',
    package: '@sapilume/core',
    suite: 'src/adapters/sqlite/global-source-directory.test.ts',
    testNamePattern: 'stops a directory preview immediately after an in-flight enumeration is superseded',
  },
  {
    name: 'configuration history accepts a response for an obsolete key',
    target: 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx',
    search: 'if (historyRequest.current !== controller || historyKeyRef.current !== key || controller.signal.aborted) return;',
    replacement: 'if (false) return;',
    package: '@sapilume/control-center',
    suite: 'src/features/settings/ConfigurationCatalogPanel.test.tsx',
    testNamePattern: 'aborts an older key and never lets its late history replace the visible key',
  },
  {
    name: 'configuration history publishes an obsolete request failure',
    target: 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx',
    search: 'if (historyRequest.current === controller && !controller.signal.aborted && !preserveError) setError(() => failure);',
    replacement: 'if (true) setError(() => failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/settings/ConfigurationCatalogPanel.test.tsx',
    testNamePattern: 'ignores an obsolete history rejection after another key becomes current',
  },
  {
    name: 'configuration catalog accepts an obsolete conflict reload after a newer commit',
    target: 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx',
    search: 'if (catalogRequest.current !== controller || controller.signal.aborted) return;',
    replacement: 'if (false) return;',
    package: '@sapilume/control-center',
    suite: 'src/features/settings/ConfigurationCatalogPanel.test.tsx',
    testNamePattern: 'cancels an obsolete conflict reload before a newer configuration command can commit',
  },
  {
    name: 'configuration catalog swallows the current request failure',
    target: 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx',
    search: 'if (catalogRequest.current === controller && !controller.signal.aborted) setError(() => failure);',
    replacement: 'if (false) setError(() => failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/settings/ConfigurationCatalogPanel.test.tsx',
    testNamePattern: 'publishes a failure from the current catalog request',
  },
  {
    name: 'configuration history refresh clears the owning command conflict',
    target: 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx',
    search: '    if (!preserveError) setError(null);',
    replacement: '    setError(null);',
    package: '@sapilume/control-center',
    suite: 'src/features/settings/ConfigurationCatalogPanel.test.tsx',
    testNamePattern: 'cancels an obsolete conflict reload before a newer configuration command can commit',
  },
  {
    name: 'configuration command leaves a conflict reload active',
    target: 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx',
    search:
      '  const save = async (entry: ConfigurationEntryView) => {\n' +
      '    const owner = lifetime.current;\n' +
      '    if (owner === null) return;\n' +
      '    catalogRequest.current?.abort();',
    replacement: '  const save = async (entry: ConfigurationEntryView) => {\n    const owner = lifetime.current;\n    if (owner === null) return;',
    package: '@sapilume/control-center',
    suite: 'src/features/settings/ConfigurationCatalogPanel.test.tsx',
    testNamePattern: 'cancels an obsolete conflict reload before a newer configuration command can commit',
  },
  {
    name: 'configuration history client drops browser cancellation',
    target: 'apps/control-center/src/api/user-control-client.ts',
    search: '      queryOf({ key, cursor: input.cursor ?? undefined, limit: input.limit }),\n      signal,',
    replacement: '      queryOf({ key, cursor: input.cursor ?? undefined, limit: input.limit }),\n      undefined,',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds replaceable dialog, directory and configuration reads to one abortable request identity',
  },
  {
    name: 'configuration catalog client drops browser cancellation',
    target: 'apps/control-center/src/api/user-control-client.ts',
    search: "this.transport.read(ConfigurationCatalogResponseSchema, '/api/v1/configuration/catalog', undefined, signal)",
    replacement: "this.transport.read(ConfigurationCatalogResponseSchema, '/api/v1/configuration/catalog')",
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds replaceable dialog, directory and configuration reads to one abortable request identity',
  },
  {
    name: 'Source delete preview swallows the current rejection',
    target: 'apps/control-center/src/features/sources/SourceInspectorContent.tsx',
    search: '        error: null,\n      });\n    } catch (failure) {\n      if (deleteDialogRequest.current === controller && !controller.signal.aborted) {',
    replacement: '        error: null,\n      });\n    } catch (failure) {\n      if (false) {',
    package: '@sapilume/control-center',
    suite: 'src/features/sources/SourceInspectorContent.test.tsx',
    testNamePattern: 'publishes a rejection from the current delete preview',
  },
  {
    name: 'Source current candidate page is discarded',
    target: 'apps/control-center/src/features/sources/SourceInspectorContent.tsx',
    search: "        current?.preview?.mode === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS' && current.preview.previewId === preview.previewId",
    replacement: '        false',
    package: '@sapilume/control-center',
    suite: 'src/features/sources/SourceInspectorContent.test.tsx',
    testNamePattern: 'publishes a current candidate page and closes its settled dialog without an active request',
  },
  {
    name: 'Source obsolete candidate page rejection contaminates a replacement preview',
    target: 'apps/control-center/src/features/sources/SourceInspectorContent.tsx',
    search: '      );\n    } catch (failure) {\n      if (deleteDialogRequest.current === controller && !controller.signal.aborted) {',
    replacement: '      );\n    } catch (failure) {\n      if (true) {',
    package: '@sapilume/control-center',
    suite: 'src/features/sources/SourceInspectorContent.test.tsx',
    testNamePattern: 'keeps a replacement preview clean when an older candidate page rejects',
  },
  {
    name: 'Source candidate page swallows the current rejection',
    target: 'apps/control-center/src/features/sources/SourceInspectorContent.tsx',
    search: '          : current,\n      );\n    } catch (failure) {\n      if (deleteDialogRequest.current === controller && !controller.signal.aborted) {',
    replacement: '          : current,\n      );\n    } catch (failure) {\n      if (false) {',
    package: '@sapilume/control-center',
    suite: 'src/features/sources/SourceInspectorContent.test.tsx',
    testNamePattern: 'publishes a rejection from the current candidate page',
  },
  {
    name: 'directory binding list swallows the current rejection',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      "      if (bindingsRequest.current === controller && !controller.signal.aborted) setListError(failure);\n    } finally {\n      observerSignal?.removeEventListener('abort', abort);",
    replacement: "      if (false) setListError(failure);\n    } finally {\n      observerSignal?.removeEventListener('abort', abort);",
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'publishes a failure from the current binding list request',
  },
  {
    name: 'directory binding page swallows the current rejection',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      '      if (bindingsRequest.current === controller && !controller.signal.aborted) setListError(failure);\n    } finally {\n      if (bindingsRequest.current === controller) {',
    replacement: '      if (false) setListError(failure);\n    } finally {\n      if (bindingsRequest.current === controller) {',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'publishes a failure from the current binding page request',
  },
  {
    name: 'directory obsolete binding page rejection publishes a list error',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      '      setBindingsCursor(response.nextCursor);\n      setListError(null);\n    } catch (failure) {\n      if (bindingsRequest.current === controller && !controller.signal.aborted) setListError(failure);\n    } finally {\n      if (bindingsRequest.current === controller) {',
    replacement:
      '      setBindingsCursor(response.nextCursor);\n      setListError(null);\n    } catch (failure) {\n      if (true) setListError(failure);\n    } finally {\n      if (bindingsRequest.current === controller) {',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'ignores an obsolete binding page rejection after a scan refresh',
  },
  {
    name: 'directory path preview swallows the current rejection',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      '      setPreview(result);\n      setPreviewPath(rootPath);\n    } catch (failure) {\n      if (previewRequest.current === controller && !controller.signal.aborted) setCommandError(() => failure);',
    replacement: '      setPreview(result);\n      setPreviewPath(rootPath);\n    } catch (failure) {\n      if (false) setCommandError(() => failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'publishes a failure from the current path preview',
  },
  {
    name: 'directory entry read swallows the current rejection',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      '      setEntriesTotal(detail.totalEntries);\n      setEntriesError(null);\n    } catch (failure) {\n      if (entriesRequest.current === controller && expandedIdRef.current === bindingId && !controller.signal.aborted) setEntriesError(failure);',
    replacement:
      '      setEntriesTotal(detail.totalEntries);\n      setEntriesError(null);\n    } catch (failure) {\n      if (false) setEntriesError(failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'isolates an obsolete entry rejection and publishes the current one',
  },
  {
    name: 'directory obsolete entry rejection publishes an error',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      '      setEntriesCursor(detail.nextCursor);\n      setEntriesTotal(detail.totalEntries);\n      setEntriesError(null);\n    } catch (failure) {\n      if (entriesRequest.current === controller && expandedIdRef.current === bindingId && !controller.signal.aborted) setEntriesError(failure);',
    replacement:
      '      setEntriesCursor(detail.nextCursor);\n      setEntriesTotal(detail.totalEntries);\n      setEntriesError(null);\n    } catch (failure) {\n      if (true) setEntriesError(failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'isolates an obsolete entry rejection and publishes the current one',
  },
  {
    name: 'directory retire preview swallows the current rejection',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      '      if (retireEpoch.current === epoch) setRetireTarget({ bindingId, drainSourceCount: result.drainSourceCount });\n    } catch (failure) {\n      if (retireEpoch.current === epoch) setCommandError(() => failure);',
    replacement:
      '      if (retireEpoch.current === epoch) setRetireTarget({ bindingId, drainSourceCount: result.drainSourceCount });\n    } catch (failure) {\n      if (false) setCommandError(() => failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'publishes a failure from the current retire preview',
  },
  {
    name: 'directory successful retire leaves its confirmation open',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search: "      if (retireEpoch.current === epoch) setRetireTarget(null);\n      setNotice(t('directoryRetiredNotice', locale));",
    replacement: "      if (false) setRetireTarget(null);\n      setNotice(t('directoryRetiredNotice', locale));",
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'closes a successfully retired target and publishes its completion notice',
  },
  {
    name: 'directory stale-retire refresh discards the current drain denominator',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search:
      '          if (retireEpoch.current === epoch) {\n            setRetireTarget({ bindingId: target.bindingId, drainSourceCount: fresh.drainSourceCount });\n          }',
    replacement: '          if (false) {\n            setRetireTarget({ bindingId: target.bindingId, drainSourceCount: fresh.drainSourceCount });\n          }',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'keeps a current stale-retire conflict open with its refreshed drain denominator',
  },
  {
    name: 'directory retire confirmation swallows the current non-conflict rejection',
    target: 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx',
    search: '      } else {\n        if (retireEpoch.current === epoch) setCommandError(() => failure);\n      }',
    replacement: '      } else {\n        if (false) setCommandError(() => failure);\n      }',
    package: '@sapilume/control-center',
    suite: 'src/features/directory-sync/DirectorySyncPanel.test.tsx',
    testNamePattern: 'publishes a non-conflict failure from the current retire confirmation',
  },
  {
    name: 'configuration history swallows the current rejection',
    target: 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx',
    search:
      '      setHistoryPage({ key, revisions: page.revisions, cursor, nextCursor: page.nextCursor, previousCursors });\n    } catch (failure) {\n      if (historyRequest.current === controller && !controller.signal.aborted && !preserveError) setError(() => failure);',
    replacement:
      '      setHistoryPage({ key, revisions: page.revisions, cursor, nextCursor: page.nextCursor, previousCursors });\n    } catch (failure) {\n      if (false) setError(() => failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/settings/ConfigurationCatalogPanel.test.tsx',
    testNamePattern: 'publishes a failure from the current history request',
  },
  {
    name: 'configuration obsolete catalog rejection publishes an error',
    target: 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx',
    search: 'if (catalogRequest.current === controller && !controller.signal.aborted) setError(() => failure);',
    replacement: 'if (true) setError(() => failure);',
    package: '@sapilume/control-center',
    suite: 'src/features/settings/ConfigurationCatalogPanel.test.tsx',
    testNamePattern: 'ignores an obsolete catalog rejection after a newer configuration command commits',
  },
];
