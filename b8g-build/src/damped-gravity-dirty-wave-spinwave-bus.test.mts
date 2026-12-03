/* SPDX-License-Identifier: BSD-3-Clause */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  NODE_STRIDE_BYTES,
  verifySpinWaveScheduler,
} from './damped-gravity-dirty-wave-spinwave-bus.mts';

describe('stealify/b8g — Damped-Gravity Dirty-Wave Spin-Wave DAG Scheduler', () => {
  it('verifies 64-byte SAB alignment, constructive firing, destructive cancellation, and damped stop', () => {
    const check = verifySpinWaveScheduler();
    assert.equal(check.ok, true);
    assert.equal(check.alignmentBytes, NODE_STRIDE_BYTES);
    assert.equal(check.constructiveFired, true);
    assert.equal(check.destructiveCancelled, true);
    assert.ok(check.dampedStopCount > 0);
  });
});
