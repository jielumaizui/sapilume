import { execFile } from 'node:child_process';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  SecureCredentialAlreadyExists,
  type CoreLauncher,
  type InstallLifecyclePlatformAdapter,
  type SecureCredentialStore,
} from './platform-adapter.js';
import {
  MacosCoreService,
  ProcessLaunchctlRunner,
} from '@sapilume/agent-connector-bridge/macos-core-service';
import { config } from '../config.js';
import { resolveInstallLayout, type InstallLayout } from '../composition/install-layout.js';

const execFileAsync = promisify(execFile);
const SECURITY_EXPECT_PATH = '/usr/bin/expect';

// `security add-generic-password ... -w` reads its two prompt responses from
// the controlling terminal, not from the child process's stdin pipe. Running
// it directly therefore blocks a headless Core at startup. Expect provides a
// private pseudo-terminal. The parent supplies the prompt data through a
// private pipe before the PTY exists, so the secret is not in argv, env,
// stdout or stderr.
const ADD_GENERIC_PASSWORD_EXPECT_SCRIPT = String.raw`
set timeout 15
log_user 0
set prompt_input [split [read stdin] "\n"]
if {[llength $prompt_input] != 5 || [lindex $prompt_input 4] ne ""} { exit 1 }
set service [lindex $prompt_input 0]
set account [lindex $prompt_input 1]
set secret [lindex $prompt_input 2]
set keychain [lindex $prompt_input 3]
if {$keychain eq ""} {
  spawn /usr/bin/security add-generic-password -s $service -a $account -w
} else {
  spawn /usr/bin/security add-generic-password -s $service -a $account -w $keychain
}
set prompt_count 0
expect {
  -re {(password data|retype password).*:} {
    send -- "$secret\r"
    incr prompt_count
    exp_continue
  }
  timeout { exit 124 }
  eof {}
}
if {$prompt_count != 2} { exit 1 }
catch wait result
exit [lindex $result 3]
`;

export interface SecurityCommand {
  args: string[];
  stdin?: string;
}

export interface SecurityCommandRunner {
  run(command: SecurityCommand): Promise<{ stdout: string }>;
}

export class SecurityCommandFailed extends Error {
  constructor(readonly exitCode: number | null, readonly stderr: string) {
    super(`macOS security command failed (${exitCode ?? 'signal'})`);
    this.name = 'SecurityCommandFailed';
  }
}

/** The post-create round-trip read did not return the secret we stored. */
export class SecureCredentialVerificationFailed extends Error {
  readonly code = 'SECURE_CREDENTIAL_VERIFICATION_FAILED';

  constructor() {
    super('credential round-trip verification failed after create');
    this.name = 'SecureCredentialVerificationFailed';
  }
}

function isMissingCredential(error: unknown): boolean {
  return (
    error instanceof SecurityCommandFailed &&
    (error.exitCode === 44 || /could not be found/i.test(error.stderr))
  );
}

function isDuplicateCredential(error: unknown): boolean {
  return (
    error instanceof SecurityCommandFailed &&
    (error.exitCode === 45 || /already exists/i.test(error.stderr))
  );
}

function stripSecurityOutputTerminator(stdout: string): string {
  if (stdout.endsWith('\r\n')) {
    return stdout.slice(0, -2);
  }
  return stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
}

function promptedPassword(command: SecurityCommand): {
  service: string;
  account: string;
  secret: string;
} | null {
  if (
    command.args[0] !== 'add-generic-password' ||
    command.args.at(-1) !== '-w' ||
    command.stdin === undefined
  ) {
    return null;
  }
  const values = command.stdin.split('\n');
  const serviceIndex = command.args.indexOf('-s');
  const accountIndex = command.args.indexOf('-a');
  const service = command.args[serviceIndex + 1];
  const account = command.args[accountIndex + 1];
  if (
    values.length !== 3 ||
    values[2] !== '' ||
    values[0] !== values[1] ||
    service === undefined ||
    account === undefined ||
    /[\r\n]/.test(service) ||
    /[\r\n]/.test(account)
  ) {
    throw new Error('invalid prompted security credential command');
  }
  return { service, account, secret: values[0] ?? '' };
}

function promptedPasswordInput(
  prompted: { service: string; account: string; secret: string },
  keychainPath: string | null,
): string {
  return `${prompted.service}\n${prompted.account}\n${prompted.secret}\n${keychainPath ?? ''}\n`;
}

/**
 * Real `security` CLI runner. Tests may bind it to a dedicated temporary
 * keychain; production deliberately leaves `keychainPath` null so macOS uses
 * the user's configured default keychain.
 */
export class ProcessSecurityCommandRunner implements SecurityCommandRunner {
  constructor(private readonly keychainPath: string | null = null) {}

  run(command: SecurityCommand): Promise<{ stdout: string }> {
    return new Promise((resolveCommand, rejectCommand) => {
      const prompted = promptedPassword(command);
      const commandArgs =
        prompted === null && this.keychainPath !== null
          ? [...command.args, this.keychainPath]
          : command.args;
      const child = spawn(
        prompted === null ? '/usr/bin/security' : SECURITY_EXPECT_PATH,
        prompted === null
          ? commandArgs
          : ['-c', ADD_GENERIC_PASSWORD_EXPECT_SCRIPT],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.once('error', rejectCommand);
      child.once('close', (code) => {
        const stderrText = Buffer.concat(stderr).toString('utf8').trim();
        if (code !== 0) {
          rejectCommand(new SecurityCommandFailed(code, stderrText));
          return;
        }
        resolveCommand({ stdout: Buffer.concat(stdout).toString('utf8') });
      });
      child.stdin.end(
        prompted === null
          ? command.stdin
          : promptedPasswordInput(prompted, this.keychainPath),
      );
    });
  }
}

export class MacosSecureCredentialStore implements SecureCredentialStore {
  constructor(
    private readonly runner: SecurityCommandRunner = new ProcessSecurityCommandRunner(),
  ) {}

  async read(service: string, account: string): Promise<string | null> {
    try {
      const result = await this.runner.run({
        args: ['find-generic-password', '-s', service, '-a', account, '-w'],
      });
      return stripSecurityOutputTerminator(result.stdout);
    } catch (error) {
      if (isMissingCredential(error)) {
        return null;
      }
      throw error;
    }
  }

  async create(service: string, account: string, secret: string): Promise<void> {
    // The security CLI's prompt pair is line-based: a secret containing a
    // line break could never round-trip, so reject it before storing anything.
    if (/[\r\n]/.test(secret)) {
      throw new SecurityCommandFailed(null, 'secret must not contain line breaks');
    }
    try {
      // `security add-generic-password -w` without a value prompts twice
      // ("password data" + "retype password"). The platform runner drives
      // that pair over a private PTY; both values must carry the secret.
      await this.runner.run({
        args: ['add-generic-password', '-s', service, '-a', account, '-w'],
        stdin: `${secret}\n${secret}\n`,
      });
    } catch (error) {
      if (isDuplicateCredential(error)) {
        throw new SecureCredentialAlreadyExists();
      }
      throw error;
    }
    // The CLI accepts a mismatched/empty store without a failing exit code;
    // only a round-trip read proves the secret landed. A poisoned item is
    // removed again so the next start retries the create cleanly.
    let verificationFailure: unknown = null;
    try {
      const stored = await this.read(service, account);
      if (stored === secret) {
        return;
      }
      verificationFailure = new SecureCredentialVerificationFailed();
    } catch (error) {
      verificationFailure = error;
    }

    try {
      await this.delete(service, account);
    } catch (cleanupFailure) {
      throw new AggregateError(
        [verificationFailure, cleanupFailure],
        'credential verification failed and the unverified Keychain item could not be removed',
      );
    }
    throw verificationFailure;
  }

  async delete(service: string, account: string): Promise<void> {
    try {
      await this.runner.run({
        args: ['delete-generic-password', '-s', service, '-a', account],
      });
    } catch (error) {
      if (isMissingCredential(error)) {
        return;
      }
      throw error;
    }
  }
}

/**
 * macOS owns its data root, Keychain access, browser opening and Core-service
 * lifecycle. Browser handoff may include a short-lived bootstrap fragment;
 * long-lived credentials and cookies never cross this seam.
 */
export class MacosPlatformAdapter implements InstallLifecyclePlatformAdapter {
  readonly kind = 'macos';
  readonly credentialStoreLabel = 'Keychain';
  readonly credentials: SecureCredentialStore;

  constructor(credentials: SecureCredentialStore = new MacosSecureCredentialStore()) {
    this.credentials = credentials;
  }

  defaultDataDir(): string {
    return join(homedir(), 'Library', 'Application Support', 'Sapilume');
  }

  async openBrowser(url: string): Promise<void> {
    await execFileAsync('open', [url]);
  }

  resolveInstallLayout(
    env: NodeJS.ProcessEnv = process.env,
    dataDirOverride?: string,
  ): InstallLayout {
    return resolveInstallLayout(env, dataDirOverride);
  }

  createCoreLauncher(layout: InstallLayout): CoreLauncher {
    return new MacosCoreService(
      { definitionPath: layout.coreServiceDefinitionPath, serviceId: layout.coreServiceId },
      new ProcessLaunchctlRunner(config.launchctlTimeoutMs.value),
    );
  }
}
