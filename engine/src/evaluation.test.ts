import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {
    assertScoringConsistent,
    evaluationStatus,
    skillLift,
    summarizeEvidence,
    taskPassRate,
    type Evidence,
    type Outcome
} from './evaluation.js';

const completeEvidence: Evidence = {
    logs: true,
    assertions: true,
    traces: true,
    verificationResults: true,
    executionMetadata: true
};

test('known-answer outcomes distinguish task failure, infrastructure, skip, and incomplete', () => {
    assert.equal(evaluationStatus(['FAILED'], summarizeEvidence(completeEvidence)), 'FAILED');
    assert.equal(evaluationStatus(['INFRASTRUCTURE_ERROR'], summarizeEvidence(completeEvidence)), 'INCOMPLETE');
    assert.equal(evaluationStatus(['TIMED_OUT'], summarizeEvidence(completeEvidence)), 'INCOMPLETE');
    assert.equal(evaluationStatus(['SKIPPED'], summarizeEvidence(completeEvidence)), 'INCOMPLETE');
    assert.equal(evaluationStatus(['INCOMPLETE'], summarizeEvidence(completeEvidence)), 'INCOMPLETE');
    assert.equal(evaluationStatus(['PASSED'], summarizeEvidence(completeEvidence)), 'PASSED');
});

test('evidence completeness is independent of task outcome and statistical confidence', () => {
    const evidence = summarizeEvidence({...completeEvidence, traces: false});
    assert.equal(evidence.complete, false);
    assert.deepEqual(evidence.missing, ['traces']);
    assert.equal(evaluationStatus(['PASSED'], evidence), 'INCOMPLETE');
});

test('known-answer pass rates and skill lift include negative lift without masking failures', () => {
    const baseline: Outcome[] = ['PASSED', 'FAILED', 'PASSED', 'FAILED'];
    const positive: Outcome[] = ['PASSED', 'PASSED', 'PASSED', 'FAILED'];
    const negative: Outcome[] = ['FAILED', 'FAILED', 'PASSED', 'FAILED'];
    assert.equal(taskPassRate(baseline), 0.5);
    assert.equal(skillLift(baseline, positive), 25);
    assert.equal(skillLift(baseline, negative), -25);
    assert.equal(skillLift(['INFRASTRUCTURE_ERROR'], positive), null);
});

test('infrastructure errors and timeouts are excluded from task correctness denominator', () => {
    assert.equal(taskPassRate(['PASSED', 'INFRASTRUCTURE_ERROR', 'TIMED_OUT', 'FAILED']), 0.5);
    assert.equal(taskPassRate(['SKIPPED', 'INCOMPLETE']), null);
});

test('incorrect or inconsistent reported scoring is rejected', () => {
    assert.doesNotThrow(() => assertScoringConsistent(['PASSED', 'FAILED'], 0.5));
    assert.throws(() => assertScoringConsistent(['PASSED', 'FAILED'], 1), /inconsistent/);
    assert.throws(() => assertScoringConsistent(['SKIPPED'], 0), /inconsistent/);
});

test('missing critical defects and regressions are detected by assertion outcomes', () => {
    const missingDefectFix: Outcome[] = ['FAILED'];
    const regression: Outcome[] = ['PASSED', 'FAILED'];
    assert.equal(evaluationStatus(missingDefectFix, summarizeEvidence(completeEvidence)), 'FAILED');
    assert.equal(taskPassRate(regression), 0.5);
    assert.equal(skillLift(['PASSED', 'PASSED'], regression), -50);
});
