import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultClineHome, defaultClinePluginDir, defaultClineSessionDir } from './cline-profile-paths.js';

describe('Cline profile paths', () => {
  it('uses explicit CLINE_HOME instead of the operating-system home', () => {
    const clineHome = join('isolated', 'cline-a');
    const environment = { CLINE_HOME: clineHome, HOME: join('decoy', 'home-b'), USERPROFILE: join('decoy', 'profile-b') };

    expect(defaultClineHome(environment)).toBe(clineHome);
    expect(defaultClinePluginDir(environment)).toBe(join(clineHome, 'plugins'));
    expect(defaultClineSessionDir(environment)).toBe(join(clineHome, 'data', 'sessions'));
  });

  it('retains the documented HOME fallback when no profile override exists', () => {
    const home = join('fallback', 'home');
    expect(defaultClineHome({ HOME: home })).toBe(join(home, '.cline'));
  });
});
