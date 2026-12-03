import {accessSync, constants, realpathSync} from 'node:fs';
import {delimiter, dirname, join} from 'node:path';
import {spawnSync, type SpawnSyncReturns} from 'node:child_process';

export type AgentId = 'codex' | 'claude';
export type AgentStatus = 'PASSED' | 'FAILED' | 'TIMED_OUT' | 'INFRASTRUCTURE_ERROR' | 'AUTHENTICATION_FAILED' | 'NOT_CONFIGURED' | 'UNSUPPORTED' | 'SKIPPED';

export type AgentObservation = {
    status: AgentStatus;
    durationMs: number;
    response: string;
    toolCalls: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    costUsd: number | null;
    skillLoaded: boolean | null;
    error: string | null;
    runtimeVersion: string | null;
};

export type AgentRequest = {
    prompt: string;
    cwd: string;
    home?: string;
    timeoutMs: number;
};

export type AgentAdapter = {
    id: AgentId;
    command: string;
    isolation: 'codex-workspace-write' | 'unverified';
    supportsIsolation: boolean;
    buildArgs(request: AgentRequest): string[];
    normalize(output: string, stderr: string, exitCode: number | null, durationMs: number): AgentObservation;
};

export type AgentExecution = {
    available: boolean;
    executable: string | null;
    observation: AgentObservation;
};

type Spawn = (command: string, args: string[], options: {cwd: string; timeout: number; encoding: 'utf8'; env: Record<string, string>}) => SpawnSyncReturns<string>;

const unavailable = (status: AgentStatus, error: string): AgentObservation => ({
    status, durationMs: 0, response: '', toolCalls: null, inputTokens: null,
    outputTokens: null, costUsd: null, skillLoaded: null, error, runtimeVersion: null
});

function agentEnvironment(executable: string, home?: string): Record<string, string> {
    const path = [...new Set([dirname(executable), dirname(process.execPath), '/usr/bin', '/bin'])].join(delimiter);
    return {
        PATH: path,
        ...(home ? {HOME: home} : process.env.HOME ? {HOME: process.env.HOME} : {})
    };
}

export function findAgentExecutable(command: string, pathValue = process.env.PATH ?? ''): string | null {
    for (const directory of pathValue.split(delimiter).filter(Boolean)) {
        const candidate = join(directory, command);
        try {
            accessSync(candidate, constants.X_OK);
            return realpathSync(candidate);
        } catch {
            continue;
        }
    }
    return null;
}

function codexObservation(output: string, stderr: string, exitCode: number | null, durationMs: number): AgentObservation {
    const events: Array<Record<string, unknown>> = [];
    for (const line of output.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            const event = JSON.parse(line) as Record<string, unknown>;
            events.push(event);
        } catch {
            continue;
        }
    }
    const messages = events.flatMap(event => {
        const item = event.item;
        if (typeof item !== 'object' || item === null) return [];
        const record = item as Record<string, unknown>;
        return record.type === 'agent_message' && typeof record.text === 'string' ? [record.text] : [];
    });
    const completed = events.find(event => event.type === 'turn.completed');
    const usage = completed?.usage as Record<string, unknown> | undefined;
    const toolCalls = events.filter(event => {
        const item = event.item;
        return typeof item === 'object' && item !== null &&
            (item as Record<string, unknown>).type === 'command_execution';
    }).length;
    const authFailure = /authentication|required login|unauthorized|not authenticated/i.test(`${stderr}\n${output}`);
    const status: AgentStatus = authFailure ? 'AUTHENTICATION_FAILED' :
        !messages.length ? 'INFRASTRUCTURE_ERROR' : exitCode === 0 ? 'PASSED' : 'FAILED';
    return {
        status, durationMs, response: messages.join('\n').slice(0, 4000), toolCalls,
        inputTokens: finiteNumber(usage?.input_tokens), outputTokens: finiteNumber(usage?.output_tokens),
        costUsd: null, skillLoaded: null,
        error: status === 'PASSED' ? null : status === 'INFRASTRUCTURE_ERROR' ? 'Codex CLI returned no agent message' : stderr.slice(0, 1000),
        runtimeVersion: null
    };
}

function claudeObservation(output: string, stderr: string, exitCode: number | null, durationMs: number): AgentObservation {
    const authFailure = /authentication|required login|unauthorized|not authenticated/i.test(`${stderr}\n${output}`);
    if (authFailure) return {...unavailable('AUTHENTICATION_FAILED', stderr.slice(0, 1000)), durationMs};
    let data: Record<string, unknown> = {};
    try {
        data = JSON.parse(output) as Record<string, unknown>;
    } catch {
        return {
            ...unavailable('INFRASTRUCTURE_ERROR', 'Claude CLI did not return valid JSON output'),
            durationMs
        };
    }
    const usage = data.usage as Record<string, unknown> | undefined;
    const hasResponse = typeof data.result === 'string';
    const status: AgentStatus = !hasResponse ? 'INFRASTRUCTURE_ERROR' :
        exitCode === 0 && data.is_error !== true ? 'PASSED' : 'FAILED';
    return {
        status, durationMs, response: typeof data.result === 'string' ? data.result.slice(0, 4000) : '',
        toolCalls: null, inputTokens: finiteNumber(usage?.input_tokens),
        outputTokens: finiteNumber(usage?.output_tokens), costUsd: finiteNumber(data.total_cost_usd),
        skillLoaded: null, error: status === 'PASSED' ? null :
            status === 'INFRASTRUCTURE_ERROR' ? 'Claude CLI returned no agent response' : stderr.slice(0, 1000),
        runtimeVersion: null
    };
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export const agentAdapters: Record<AgentId, AgentAdapter> = {
    codex: {
        id: 'codex',
        command: 'codex',
        isolation: 'codex-workspace-write',
        supportsIsolation: true,
        buildArgs: request => [
            'exec', '--json', '--sandbox', 'workspace-write', '--ask-for-approval', 'never',
            '--cd', request.cwd, request.prompt
        ],
        normalize: codexObservation
    },
    claude: {
        id: 'claude',
        command: 'claude',
        isolation: 'unverified',
        supportsIsolation: false,
        buildArgs: request => [
            '--print', '--output-format', 'json', '--permission-mode', 'acceptEdits',
            '--tools', 'Read,Write,Edit,Glob,Grep', '--add-dir', request.cwd, request.prompt
        ],
        normalize: claudeObservation
    }
};

export function executeAgent(
    adapter: AgentAdapter,
    request: AgentRequest,
    options: {approved: boolean; pathValue?: string; spawn?: Spawn}
): AgentExecution {
    if (!options.approved) return {available: false, executable: null, observation: unavailable('SKIPPED', 'agent execution requires explicit --allow-agent-execution consent')};
    if (!adapter.supportsIsolation) return {available: false, executable: null, observation: unavailable('UNSUPPORTED', 'no verified isolated execution mode is available for this agent adapter')};
    const executable = findAgentExecutable(adapter.command, options.pathValue);
    if (!executable) return {available: false, executable: null, observation: unavailable('NOT_CONFIGURED', `${adapter.command} CLI is not installed or not on PATH`)};
    if (adapter.id !== 'codex') {
        return {available: false, executable, observation: unavailable('UNSUPPORTED', 'this adapter has no verified isolated execution mode')};
    }
    const start = Date.now();
    const run = options.spawn ?? spawnSync;
    const isolationHelp = run(executable, ['exec', '--help'], {
        cwd: request.cwd,
        timeout: 5000,
        encoding: 'utf8',
        env: agentEnvironment(executable, request.home)
    });
    const helpText = `${isolationHelp.stdout ?? ''}\n${isolationHelp.stderr ?? ''}`.toString();
    if (isolationHelp.error || isolationHelp.status !== 0 ||
        !helpText.includes('--sandbox') || !helpText.includes('workspace-write')) {
        return {
            available: false,
            executable,
            observation: {...unavailable('UNSUPPORTED', 'Codex CLI did not verify the required workspace-write sandbox mode'), durationMs: Date.now() - start}
        };
    }
    const result = run(executable, adapter.buildArgs(request), {
        cwd: request.cwd,
        timeout: Math.min(Math.max(1, request.timeoutMs), 60_000),
        encoding: 'utf8',
        env: agentEnvironment(executable, request.home)
    });
    const durationMs = Date.now() - start;
    const timeout = result.error && (
        (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ||
        result.error.message.toLowerCase().includes('timed out')
    );
    if (timeout) {
        return {available: true, executable, observation: {...unavailable('TIMED_OUT', 'agent execution exceeded the configured time limit'), durationMs}};
    }
    if (result.error) {
        return {available: true, executable, observation: {...unavailable('INFRASTRUCTURE_ERROR', result.error.message), durationMs}};
    }
    return {
        available: true,
        executable,
        observation: adapter.normalize(result.stdout?.toString() ?? '', result.stderr?.toString() ?? '', result.status, durationMs)
    };
}
