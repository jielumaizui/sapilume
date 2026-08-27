export const mutations = [
  {
    name: 'Windows OpenClaw rejects a foreign public registration',
    target: 'apps/core/src/adapters/openclaw/windows-openclaw-plugin-installer.ts',
    search:
      "if (before.registered && !before.exactRegistration) throw new OpenClawPluginInstallFailed('refusing to remove an unverified OpenClaw registration');",
    replacement: "if (false) throw new OpenClawPluginInstallFailed('refusing to remove an unverified OpenClaw registration');",
    suite: 'src/adapters/openclaw/openclaw-plugin-installer.test.ts',
    testNamePattern: 'refuses a foreign registration instead of treating public hook settings as owned residue',
  },
  {
    name: 'Windows OpenClaw preserves required public hooks during install',
    target: 'apps/core/src/adapters/openclaw/windows-openclaw-plugin-installer.ts',
    search: '      await this.ensureHooks(before.hooks);',
    replacement: '      void before.hooks;',
    suite: 'src/adapters/openclaw/openclaw-plugin-installer.test.ts',
    testNamePattern: 'uses the public linked install and removes its registration and exact owned file group together',
  },
  {
    name: 'Windows OpenClaw removes its public hooks during uninstall',
    target: 'apps/core/src/adapters/openclaw/windows-openclaw-plugin-installer.ts',
    search: '    await this.removeHooks(before.hooks);',
    replacement: '    void before.hooks;',
    suite: 'src/adapters/openclaw/openclaw-plugin-installer.test.ts',
    testNamePattern: 'removes owned hooks even when registration and local files are already absent',
  },
];
