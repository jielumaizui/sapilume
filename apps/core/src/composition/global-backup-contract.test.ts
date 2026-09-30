import { describe, expect, it } from 'vitest';
import { BACKUP_FORMAT_VERSION, BACKUP_KEY_ACCOUNT, BACKUP_MAGIC } from './backup-archive.js';

describe('global backup wire identity', () => {
  it('has one exact SAPBK02 format and versioned key slot', () => {
    expect(BACKUP_MAGIC).toEqual(Buffer.from('SAPBK02\0', 'ascii'));
    expect(BACKUP_FORMAT_VERSION).toBe(2);
    expect(BACKUP_KEY_ACCOUNT).toBe('local-backup-key/v1');
  });
});
