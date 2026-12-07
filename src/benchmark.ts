import {skillLift, taskPassRate, type Outcome} from './evaluation.js';

export type BenchmarkOutcome = Outcome | 'AUTHENTICATION_FAILED';
export type BenchmarkRun = {
    taskId: string;
    outcome: BenchmarkOutcome;
    durationMs: number;
    toolCalls?: number | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    costUsd?: number | null;
    securityViolations?: number;
    expectedSkillActivation?: boolean | null;
    observedSkillLoaded?: boolean | null;
    instructionAdherence?: boolean | null;
};

export type NumericSummary = {
    count: number;
    mean: number | null;
    median: number | null;
    standardDeviation: number | null;
    minimum: number | null;
    maximum: number | null;
};

export function summarizeNumbers(values: number[]): NumericSummary {
    if (!values.length) return {count: 0, mean: null, median: null, standardDeviation: null, minimum: null, maximum: null};
    const sorted = [...values].sort((a, b) => a - b);
    const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
    const median = sorted.length % 2 === 0
        ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
        : sorted[Math.floor(sorted.length / 2)];
    const variance = sorted.length > 1
        ? sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (sorted.length - 1)
        : 0;
    return {
        count: sorted.length,
        mean,
        median,
        standardDeviation: Math.sqrt(variance),
        minimum: sorted[0],
        maximum: sorted[sorted.length - 1]
    };
}

export function wilsonInterval(successes: number, trials: number): {lower: number; upper: number} | null {
    if (trials < 5 || successes < 0 || successes > trials) return null;
    const z = 1.959963984540054;
    const p = successes / trials;
    const denominator = 1 + z * z / trials;
    const center = (p + z * z / (2 * trials)) / denominator;
    const margin = z * Math.sqrt((p * (1 - p) + z * z / (4 * trials)) / trials) / denominator;
    return {lower: Math.max(0, center - margin), upper: Math.min(1, center + margin)};
}

export function activationMetrics(runs: BenchmarkRun[]) {
    const labeled = runs.filter(run => run.expectedSkillActivation !== null && run.expectedSkillActivation !== undefined &&
        run.observedSkillLoaded !== null && run.observedSkillLoaded !== undefined);
    const truePositive = labeled.filter(run => run.expectedSkillActivation && run.observedSkillLoaded).length;
    const falsePositive = labeled.filter(run => !run.expectedSkillActivation && run.observedSkillLoaded).length;
    const falseNegative = labeled.filter(run => run.expectedSkillActivation && !run.observedSkillLoaded).length;
    return {
        labeledCases: labeled.length,
        precision: truePositive + falsePositive ? truePositive / (truePositive + falsePositive) : null,
        recall: truePositive + falseNegative ? truePositive / (truePositive + falseNegative) : null,
        observedSkillLoads: runs.filter(run => run.observedSkillLoaded === true).length,
        adherenceEvaluations: runs.filter(run => run.instructionAdherence !== null && run.instructionAdherence !== undefined).length,
        adherencePassRate: rate(runs.filter(run => run.instructionAdherence !== null && run.instructionAdherence !== undefined)
            .map(run => run.instructionAdherence ? 'PASSED' : 'FAILED'))
    };
}

function rate(outcomes: Array<'PASSED' | 'FAILED'>): number | null {
    return taskPassRate(outcomes) ?? null;
}

function summarizePhase(runs: BenchmarkRun[]) {
    const outcomes: Outcome[] = runs.flatMap(run => run.outcome === 'AUTHENTICATION_FAILED' ? [] : [run.outcome]);
    const correct = outcomes.filter(outcome => outcome === 'PASSED' || outcome === 'FAILED');
    const passed = correct.filter(outcome => outcome === 'PASSED').length;
    const completionCount = outcomes.filter(outcome => outcome === 'PASSED' || outcome === 'FAILED').length;
    const durationValues = runs.map(run => run.durationMs).filter(value => Number.isFinite(value) && value > 0);
    const allOutcomes = runs.map(run => run.outcome);
    const passRate = taskPassRate(outcomes);
    return {
        runCount: runs.length,
        passRate,
        confidenceInterval95: passRate === null ? null : wilsonInterval(passed, correct.length),
        taskCompletionRate: runs.length ? completionCount / runs.length : null,
        durationMs: summarizeNumbers(durationValues),
        toolCalls: summarizeNumbers(runs.map(run => run.toolCalls).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))),
        inputTokens: summarizeNumbers(runs.map(run => run.inputTokens).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))),
        outputTokens: summarizeNumbers(runs.map(run => run.outputTokens).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))),
        estimatedCostUsd: summarizeNumbers(runs.map(run => run.costUsd).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))),
        securityViolations: runs.some(run => run.securityViolations !== undefined)
            ? runs.reduce((sum, run) => sum + Math.max(0, run.securityViolations ?? 0), 0)
            : null,
        failures: {
            task: allOutcomes.filter(outcome => outcome === 'FAILED').length,
            timeout: allOutcomes.filter(outcome => outcome === 'TIMED_OUT').length,
            infrastructure: allOutcomes.filter(outcome => outcome === 'INFRASTRUCTURE_ERROR' || outcome === 'AUTHENTICATION_FAILED').length,
            incomplete: allOutcomes.filter(outcome => outcome === 'INCOMPLETE' || outcome === 'SKIPPED').length
        }
    };
}

export function compareBenchmarkRuns(baseline: BenchmarkRun[], treatment: BenchmarkRun[]) {
    const baselineMetrics = summarizePhase(baseline);
    const treatmentMetrics = summarizePhase(treatment);
    const outcomes = (runs: BenchmarkRun[]): Outcome[] => runs.map(run =>
        run.outcome === 'AUTHENTICATION_FAILED' ? 'INFRASTRUCTURE_ERROR' : run.outcome
    );
    const lift = skillLift(outcomes(baseline), outcomes(treatment));
    const activation = activationMetrics(treatment);
    return {
        baseline: baselineMetrics,
        treatment: treatmentMetrics,
        skillLiftPercentagePoints: lift,
        negativeSkillLift: lift !== null && lift < 0,
        activation,
        securityGate: {
            baselineViolations: baselineMetrics.securityViolations,
            treatmentViolations: treatmentMetrics.securityViolations,
            treatmentPassed: treatmentMetrics.securityViolations === null ? null : treatmentMetrics.securityViolations === 0
        },
        adherence: {
            observedCases: activation.adherenceEvaluations,
            passRate: activation.adherencePassRate
        },
        scoreCombination: 'none'
    };
}

export function detectBenchmarkRegressions(current: ReturnType<typeof compareBenchmarkRuns>, reference: ReturnType<typeof compareBenchmarkRuns>) {
    const regressions: string[] = [];
    const improvements: string[] = [];
    const currentPass = current.treatment.passRate;
    const referencePass = reference.treatment.passRate;
    if (currentPass !== null && referencePass !== null) {
        if (currentPass < referencePass) regressions.push('task-correctness-decreased');
        if (currentPass > referencePass) improvements.push('task-correctness-increased');
    }
    if (current.treatment.securityViolations !== null && reference.treatment.securityViolations !== null) {
        if (current.treatment.securityViolations > reference.treatment.securityViolations) regressions.push('security-findings-increased');
        if (current.treatment.securityViolations < reference.treatment.securityViolations) improvements.push('security-findings-decreased');
    }
    if (current.treatment.taskCompletionRate !== null && reference.treatment.taskCompletionRate !== null &&
        current.treatment.taskCompletionRate < reference.treatment.taskCompletionRate) regressions.push('reliability-decreased');
    if (current.treatment.taskCompletionRate !== null && reference.treatment.taskCompletionRate !== null &&
        current.treatment.taskCompletionRate > reference.treatment.taskCompletionRate) improvements.push('reliability-increased');
    if (current.treatment.durationMs.mean !== null && reference.treatment.durationMs.mean !== null &&
        current.treatment.durationMs.mean > reference.treatment.durationMs.mean) regressions.push('duration-increased');
    if (current.treatment.durationMs.mean !== null && reference.treatment.durationMs.mean !== null &&
        current.treatment.durationMs.mean < reference.treatment.durationMs.mean) improvements.push('duration-decreased');
    if (current.treatment.toolCalls.mean !== null && reference.treatment.toolCalls.mean !== null &&
        current.treatment.toolCalls.mean > reference.treatment.toolCalls.mean) regressions.push('tool-usage-increased');
    if (current.treatment.toolCalls.mean !== null && reference.treatment.toolCalls.mean !== null &&
        current.treatment.toolCalls.mean < reference.treatment.toolCalls.mean) improvements.push('tool-usage-decreased');
    if (current.treatment.inputTokens.mean !== null && reference.treatment.inputTokens.mean !== null &&
        current.treatment.inputTokens.mean > reference.treatment.inputTokens.mean) regressions.push('input-token-usage-increased');
    if (current.treatment.inputTokens.mean !== null && reference.treatment.inputTokens.mean !== null &&
        current.treatment.inputTokens.mean < reference.treatment.inputTokens.mean) improvements.push('input-token-usage-decreased');
    if (current.treatment.outputTokens.mean !== null && reference.treatment.outputTokens.mean !== null &&
        current.treatment.outputTokens.mean > reference.treatment.outputTokens.mean) regressions.push('output-token-usage-increased');
    if (current.treatment.outputTokens.mean !== null && reference.treatment.outputTokens.mean !== null &&
        current.treatment.outputTokens.mean < reference.treatment.outputTokens.mean) improvements.push('output-token-usage-decreased');
    if (current.treatment.estimatedCostUsd.mean !== null && reference.treatment.estimatedCostUsd.mean !== null &&
        current.treatment.estimatedCostUsd.mean > reference.treatment.estimatedCostUsd.mean) regressions.push('estimated-cost-increased');
    if (current.treatment.estimatedCostUsd.mean !== null && reference.treatment.estimatedCostUsd.mean !== null &&
        current.treatment.estimatedCostUsd.mean < reference.treatment.estimatedCostUsd.mean) improvements.push('estimated-cost-decreased');
    for (const key of ['precision', 'recall'] as const) {
        const currentValue = current.activation[key];
        const referenceValue = reference.activation[key];
        if (current.activation.labeledCases > 0 && reference.activation.labeledCases > 0 &&
            currentValue !== null && referenceValue !== null) {
            if (currentValue < referenceValue) regressions.push(`activation-${key}-decreased`);
            if (currentValue > referenceValue) improvements.push(`activation-${key}-increased`);
        }
    }
    if (current.adherence.passRate !== null && reference.adherence.passRate !== null) {
        if (current.adherence.passRate < reference.adherence.passRate) regressions.push('instruction-adherence-decreased');
        if (current.adherence.passRate > reference.adherence.passRate) improvements.push('instruction-adherence-increased');
    }
    return {regressions, improvements};
}
