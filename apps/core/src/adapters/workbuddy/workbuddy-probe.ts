import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { WORKBUDDY_INSTALLATION_ID_FILENAME, WORKBUDDY_INSTALLATION_ID_PATTERN } from '@sapilume/agent-connector-bridge/workbuddy-native';
import type { WorkBuddyInstallationProbe, WorkBuddyProbeResult } from './workbuddy-observation.js';

/** Read-only native application/profile observation; never launches WorkBuddy or opens chat files. */
export class NativeWorkBuddyInstallationProbe implements WorkBuddyInstallationProbe {
  constructor(
    private readonly profileRoot: string,
    private readonly appRoot: string = process.env['WORKBUDDY_APP_PATH'] ??
      (process.platform === 'win32' ? join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe') : '/Applications/WorkBuddy.app'),
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}
  async probeWorkBuddy(): Promise<WorkBuddyProbeResult> {
    const result: WorkBuddyProbeResult = { desktop: { version: null, error: null }, installationId: null, installationIdError: null };
    if (this.platform !== 'darwin' && this.platform !== 'win32') return result;
    let version: string | null = null;
    try {
      if (this.platform === 'win32') {
        const literal = this.appRoot.replaceAll("'", "''");
        const { stdout } = await promisify(execFile)(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            `$ErrorActionPreference='Stop'; $v=(Get-Item -LiteralPath '${literal}').VersionInfo; ` +
              '@{name=$v.ProductName;version=$v.ProductVersion}|ConvertTo-Json -Compress',
          ],
          { encoding: 'utf8', timeout: 5000, maxBuffer: 16384, windowsHide: true },
        );
        const info: unknown = JSON.parse(stdout.replace(/^\uFEFF/u, ''));
        if (
          info === null ||
          typeof info !== 'object' ||
          !('name' in info) ||
          info.name !== 'WorkBuddy' ||
          !('version' in info) ||
          typeof info.version !== 'string' ||
          !info.version.trim()
        )
          throw new Error('executable identity');
        version = info.version.trim();
      } else {
        const plist = readUtf8RegularFileNoFollow(join(this.appRoot, 'Contents', 'Info.plist'), 1024 * 1024).content;
        if (!/<key>CFBundleIdentifier<\/key>\s*<string>com\.tencent\.workbuddy\.mac<\/string>/u.test(plist)) throw new Error('bundle identity');
        version = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1] ?? null;
        if (version === null) throw new Error('bundle version');
      }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? result : { ...result, desktop: { version: null, error: 'WORKBUDDY_BUNDLE_INVALID' } };
    }
    try {
      const id = readUtf8RegularFileNoFollow(join(this.profileRoot, WORKBUDDY_INSTALLATION_ID_FILENAME), 4096).content.trim();
      if (!WORKBUDDY_INSTALLATION_ID_PATTERN.test(id)) throw new Error('installation identity');
      return { desktop: { version, error: null }, installationId: id, installationIdError: null };
    } catch (error) {
      return {
        desktop: { version, error: null },
        installationId: null,
        installationIdError: (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'WORKBUDDY_INSTALLATION_ID_INVALID',
      };
    }
  }
}
