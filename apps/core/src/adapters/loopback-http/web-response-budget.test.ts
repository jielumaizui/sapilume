import { describe, expect, it } from 'vitest';
import { requiredEndpointBudgetFailures } from '../../../performance/web-response-budget.js';
import { COGNITION_HIVE_TILE_ROUTE, COGNITION_LIST_ROUTE } from './contracts/hive.js';

const TWO_MIB = 2 * 1024 * 1024;

describe('web performance required-endpoint response budget', () => {
  it('rejects an oversized real Hive tile body', () => {
    expect(
      requiredEndpointBudgetFailures(
        [
          {
            [COGNITION_HIVE_TILE_ROUTE]: { sampleCount: 1, maxResponseBytes: TWO_MIB + 1 },
            [COGNITION_LIST_ROUTE]: { sampleCount: 1, maxResponseBytes: 1_024 },
          },
        ],
        [COGNITION_HIVE_TILE_ROUTE, COGNITION_LIST_ROUTE],
        TWO_MIB,
      ),
    ).toEqual([`RESPONSE_BYTE_BUDGET:${COGNITION_HIVE_TILE_ROUTE}:${TWO_MIB + 1}>${TWO_MIB}`]);
  });

  it('rejects an empty required cognition-list sample even when the observed tile body is small', () => {
    expect(
      requiredEndpointBudgetFailures(
        [{ [COGNITION_HIVE_TILE_ROUTE]: { sampleCount: 2, maxResponseBytes: 1_024 } }],
        [COGNITION_HIVE_TILE_ROUTE, COGNITION_LIST_ROUTE],
        TWO_MIB,
      ),
    ).toEqual([`MISSING_REQUIRED_ENDPOINT:${COGNITION_LIST_ROUTE}`]);
  });
});
