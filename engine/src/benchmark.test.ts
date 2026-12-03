import {test} from 'node:test';
import assert from 'node:assert/strict';
import {activationMetrics, compareBenchmarkRuns, detectBenchmarkRegressions, summarizeNumbers, wilsonInterval, type BenchmarkRun} from './benchmark.js';

const run = (outcome: BenchmarkRun['outcome'], extra: Partial<BenchmarkRun> = {}): BenchmarkRun => ({
    taskId: 'task-1', outcome, durationMs: 100, ...extra
});

test('numeric summaries report mean, median, sample deviation, minimum, and maximum', () => {
    assert.deepEqual(summarizeNumbers([1, 2, 3]), {
        count: 3, mean: 2, median: 2, standardDeviation: 1, minimum: 1, maximum: 3
    });
    assert.equal(summarizeNumbers([]).mean, null);
});

test('confidence intervals are withheld for small samples', () => {
    assert.equal(wilsonInterval(2, 4), null);
    const interval = wilsonInterval(8, 10);
    assert.ok(interval);
    assert.ok(interval.lower < 0.8 && interval.upper > 0.8);
});

test('paired outcomes report negative skill lift without combining scores', () => {
    const result = compareBenchmarkRuns([run('PASSED'), run('PASSED')], [run('FAILED'), run('PASSED')]);
    assert.equal(result.skillLiftPercentagePoints, -50);
    assert.equal(result.negativeSkillLift, true);
    assert.equal(result.scoreCombination, 'none');
});

test('activation precision and recall require labeled and observed cases', () => {
    const metrics = activationMetrics([
        run('PASSED', {expectedSkillActivation: true, observedSkillLoaded: true}),
        run('PASSED', {expectedSkillActivation: false, observedSkillLoaded: true}),
        run('PASSED', {expectedSkillActivation: true, observedSkillLoaded: false}),
        run('PASSED', {observedSkillLoaded: true})
    ]);
    assert.equal(metrics.labeledCases, 3);
    assert.equal(metrics.precision, 0.5);
    assert.equal(metrics.recall, 0.5);
    assert.equal(metrics.observedSkillLoads, 3);
});

test('comparison separately detects correctness, security, and resource regressions', () => {
    const reference = compareBenchmarkRuns([run('PASSED')], [run('PASSED', {durationMs: 50, securityViolations: 0})]);
    const current = compareBenchmarkRuns([run('PASSED')], [run('FAILED', {durationMs: 150, securityViolations: 1})]);
    assert.deepEqual(detectBenchmarkRegressions(current, reference).regressions, [
        'task-correctness-decreased',
        'security-findings-increased',
        'duration-increased'
    ]);
});

test('regression analysis reports activation and adherence changes only with observed evidence', () => {
    const referenceRuns = [
        run('PASSED', {expectedSkillActivation: true, observedSkillLoaded: true, instructionAdherence: true})
    ];
    const currentRuns = [
        run('PASSED', {expectedSkillActivation: true, observedSkillLoaded: false, instructionAdherence: false})
    ];
    const reference = compareBenchmarkRuns(referenceRuns, referenceRuns);
    const current = compareBenchmarkRuns(referenceRuns, currentRuns);
    assert.deepEqual(detectBenchmarkRegressions(current, reference).regressions, [
        'activation-recall-decreased',
        'instruction-adherence-decreased'
    ]);
});

test('infrastructure failures do not count as completed tasks or pass-rate trials', () => {
    const result = compareBenchmarkRuns([run('INFRASTRUCTURE_ERROR')], [run('TIMED_OUT')]);
    assert.equal(result.baseline.passRate, null);
    assert.equal(result.treatment.taskCompletionRate, 0);
    assert.equal(result.treatment.failures.timeout, 1);
});
