import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Default Core compositions probe only a non-existent test profile. Individual
// tests inject native fixtures explicitly, so the suite never reads a user's
// Claude Code or Hermes configuration by accident.
process.env['CLAUDE_CONFIG_DIR'] = join(tmpdir(), 'sapilume-core-test-claude-config');
process.env['HERMES_HOME'] = join(tmpdir(), 'sapilume-core-test-hermes-home');

process.env['WORKBUDDY_CONFIG_DIR'] = join(tmpdir(), 'sapilume-core-test-workbuddy-profile');
