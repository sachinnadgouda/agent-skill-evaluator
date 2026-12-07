export type Outcome =
    | 'PASSED'
    | 'FAILED'
    | 'INCOMPLETE'
    | 'TIMED_OUT'
    | 'INFRASTRUCTURE_ERROR'
    | 'SKIPPED';

export type Evidence = {
    logs: boolean;
    assertions: boolean;
    traces: boolean;
    verificationResults: boolean;
    executionMetadata: boolean;
};

export type EvidenceSummary = {
    expected: Evidence;
    required: Array<keyof Evidence>;
    complete: boolean;
    missing: Array<keyof Evidence>;
};

export function summarizeEvidence(
    evidence: Evidence,
    required: Array<keyof Evidence> = Object.keys(evidence) as Array<keyof Evidence>
): EvidenceSummary {
    const missing = required.filter(key => !evidence[key]);
    return {expected: evidence, required, complete: missing.length === 0, missing};
}

export function taskPassRate(outcomes: Outcome[]): number | null {
    const taskResults = outcomes.filter(outcome => outcome === 'PASSED' || outcome === 'FAILED');
    if (!taskResults.length) return null;
    return taskResults.filter(outcome => outcome === 'PASSED').length / taskResults.length;
}

export function evaluationStatus(outcomes: Outcome[], evidence: EvidenceSummary): 'PASSED' | 'FAILED' | 'INCOMPLETE' {
    if (outcomes.includes('FAILED')) return 'FAILED';
    if (outcomes.some(outcome => outcome !== 'PASSED') || !evidence.complete) return 'INCOMPLETE';
    return 'PASSED';
}

export function skillLift(baseline: Outcome[], treatment: Outcome[]): number | null {
    const baselineRate = taskPassRate(baseline);
    const treatmentRate = taskPassRate(treatment);
    if (baselineRate === null || treatmentRate === null) return null;
    return 100 * (treatmentRate - baselineRate);
}

export function assertScoringConsistent(outcomes: Outcome[], reportedPassRate: number): void {
    const expected = taskPassRate(outcomes);
    if (expected === null || !Number.isFinite(reportedPassRate) || expected !== reportedPassRate) {
        throw new Error(`reported pass rate ${reportedPassRate} is inconsistent with verifiable task outcomes`);
    }
}
