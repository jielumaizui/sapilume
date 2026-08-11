import { describe, expect, it } from 'vitest';
import { globalReadState } from './global-read-state';

const response = (readiness: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED') => ({
  readModel: { readiness, lastErrorCode: readiness === 'FAILED' ? 'BROKEN' : null },
});

describe('globalReadState', () => {
  it('keeps the six reading states mutually exclusive', () => {
    expect(globalReadState({ data: null, queryError: null, rowCount: 0 }).kind).toBe('loading');
    expect(globalReadState({ data: response('CURRENT'), queryError: null, rowCount: 1 }).kind).toBe('ready-data');
    expect(globalReadState({ data: response('CURRENT'), queryError: null, rowCount: 0 }).kind).toBe('ready-empty');
    expect(globalReadState({ data: response('UPDATING'), queryError: null, rowCount: 0 }).kind).toBe('updating');
    expect(globalReadState({ data: response('DEGRADED'), queryError: null, rowCount: 3 }).kind).toBe('degraded');
    expect(globalReadState({ data: response('FAILED'), queryError: null, rowCount: 0 }).kind).toBe('failed');
    expect(globalReadState({ data: response('CURRENT'), queryError: new Error('offline'), rowCount: 3 }).kind).toBe('failed');
  });
});
