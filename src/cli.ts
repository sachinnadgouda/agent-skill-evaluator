#!/usr/bin/env node
import {readFileSync, realpathSync, statSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runEngine} from './index.js';
import {validateArchive} from './archive.js';

export const rootHelp = `skill-eval evaluates agent skills for structure, security, behavior, and quality.

Usage:
  skill-eval <command> [arguments] [flags]

Commands:
  evaluate <path>       Run all configured evaluations (the default)
  security scan <path>  Analyze security risks without executing the skill
  validate <path>       Validate SKILL.md, frontmatter, and local references
  validate-archive <zip> Validate archive entries without extracting them
  compare <path>        Compare configured baseline and skill test cases
  benchmark <path>      Run paired agent evaluation (Codex capability-gated)
  report <path>         Generate HTML from the latest evaluation or benchmark
  help [command]        Show command help
  --version, -v         Show version
  --help, -h            Show help

An evaluation with no category selected runs all applicable checks. Functional
and baseline checks require configuration and explicit host-execution consent,
or are reported as skipped; the overall evaluation is incomplete, not successful.
Configured live benchmark tasks remain incomplete until the explicit benchmark
command is run with an agent, project template, and consent.

Examples:
  skill-eval evaluate ./my-skill --allow-host-execution
  skill-eval evaluate ./my-skill --all
  skill-eval evaluate ./my-skill --checks all
  skill-eval evaluate ./my-skill --checks functional
  skill-eval security scan ./my-skill --strict
  skill-eval validate ./my-skill
  skill-eval compare ./my-skill
  skill-eval benchmark ./my-skill --agent codex --project ./task --allow-agent-execution
  skill-eval compare ./my-skill --reference-skill ./previous-skill --agent codex --project ./task --allow-agent-execution

Exit codes:
  0  Requested checks completed and passed
  1  Evaluation failed or policy violations detected
  2  Invalid arguments or configuration
  3  Required evaluation could not complete`;

export function commandHelp(topic = ''): string {
    switch (topic) {
        case 'evaluate': return `Run the complete applicable evaluation suite, or select checks.

Usage: skill-eval evaluate <path> [--all] [--checks all|security|structure|functional|baseline|quality] [--runs N] [--output file] [--allow-host-execution]

With no category flag, --all, and --checks all, the same full suite runs.
Missing functional/baseline configuration is reported as skipped/incomplete.
Quality is a summary; --checks quality alone reports NOT_CONFIGURED and exit 3.
Reports default to ./reports/<skill-name>-<path-hash>/result.json; use --output
to select a result file without writing inside the skill directory.
Configured live benchmark tasks require the explicit benchmark command and
agent-execution consent; evaluate reports them incomplete until then.
Configured host commands require both an allowlist and explicit opt-in; required
isolation is skipped if an isolation backend is unavailable.
`;
        case 'security':
        case 'security-scan': return `Scan skills for prompt injection, credential exposure, exfiltration,
dangerous commands, obfuscation, excessive permissions, and supply-chain risks.
The scanner reads text only and never executes skill instructions.

Usage: skill-eval security scan <path> [--strict] [--recursive] [--format json|html] [--output file]
`;
        case 'validate': return 'Validate SKILL.md frontmatter and referenced local files.\n\nUsage: skill-eval validate <path>\n';
        case 'validate-archive': return "Validate a zip archive's paths, entry types, and uncompressed size limits without extraction.\n\nUsage: skill-eval validate-archive <zip>\n";
        case 'compare': return 'Compare configured baseline test cases or two skill versions.\n\nUsage: skill-eval compare <path> [--runs N] [--output file] [--allow-host-execution]\n       skill-eval compare <path> --reference-skill <directory> --agent codex|claude --project <directory> [--runs N] [--output file] [--allow-agent-execution]\nReports default under ./reports/<skill-name>-<path-hash>; --output selects a result file.\nSkill-version comparisons require objective benchmark assertions in eval.json.\n';
        case 'benchmark': return 'Run paired baseline-versus-skill tasks through an agent adapter.\n\nUsage: skill-eval benchmark <path> --agent codex|claude --project <directory> [--runs N] [--output file] [--allow-agent-execution]\nRequires eval.json benchmark.tasks with objective output or file assertions. Codex requires a CLI-advertised workspace-write sandbox; Claude is currently unsupported because no verified sandbox mode is implemented. Agent execution requires explicit consent; unsupported isolation or missing tools are reported incomplete.\n';
        case 'report': return 'Generate an HTML report from the latest default-location evaluation/benchmark JSON, or a legacy <path>/reports result.\n\nUsage: skill-eval report <path>\n';
        default: return rootHelp + '\n';
    }
}

const isHelp = (arg: string | undefined) => arg === '--help' || arg === '-h';
const commands = new Set(['evaluate', 'validate', 'validate-archive', 'compare', 'benchmark', 'report']);
const valueFlags = new Set(['--checks', '--runs', '--format', '--output', '--agent', '--project', '--reference-skill']);

export function validateArgs(args: string[]): void {
    const cmd = args[0];
    let hasAll = false;
    let hasReference = false;
    let hasAgent = false;
    let hasProject = false;
    let agentConsent = false;
    let hostConsent = false;
    const selections: string[] = [];
    for (let i = 2; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--all') {
            if (cmd !== 'evaluate') throw new Error(`${cmd} does not support --all`);
            hasAll = true;
        } else if (arg === '--strict' || arg === '--recursive') {
            if (cmd !== 'security-scan') throw new Error(`${arg} is only supported by \`security scan\``);
        } else if (arg === '--allow-host-execution') {
            if (cmd !== 'evaluate' && cmd !== 'compare') throw new Error('--allow-host-execution is only supported by evaluate or compare');
            hostConsent = true;
        } else if (arg === '--allow-agent-execution') {
            if (cmd !== 'benchmark' && cmd !== 'compare') throw new Error('--allow-agent-execution is only supported by benchmark or skill-version compare');
            agentConsent = true;
        } else if (valueFlags.has(arg)) {
            const value = args[++i];
            if (!value || value.startsWith('-')) {
                if (arg === '--agent') throw new Error('--agent requires codex or claude');
                if (arg === '--project') throw new Error('--project requires a directory path');
                if (arg === '--reference-skill') throw new Error('--reference-skill requires a skill directory path');
                throw new Error(`${arg} requires a value`);
            }
            switch (arg) {
                case '--checks':
                    if (cmd !== 'evaluate') throw new Error('--checks is only supported by evaluate');
                    if (!['all', 'security', 'structure', 'functional', 'baseline', 'quality'].includes(value)) throw new Error(`unsupported check ${JSON.stringify(value)}; choose all, security, structure, functional, baseline, or quality`);
                    selections.push(value);
                    break;
                case '--runs':
                    if (!['evaluate', 'compare', 'benchmark'].includes(cmd)) throw new Error('--runs is only supported by evaluate, compare, or benchmark');
                    if (!/^\+?\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) throw new Error('--runs must be an integer from 1 to 100');
                    break;
                case '--format':
                    if (cmd !== 'security-scan' || !['json', 'html'].includes(value)) throw new Error('--format for security scan must be json or html');
                    break;
                case '--output':
                    if (!['security-scan', 'evaluate', 'compare', 'benchmark'].includes(cmd)) throw new Error('--output is only supported by evaluate, compare, benchmark, or security scan');
                    break;
                case '--agent':
                    if (cmd !== 'benchmark' && cmd !== 'compare') throw new Error('--agent is only supported by benchmark or skill-version compare');
                    if (!['codex', 'claude'].includes(value)) throw new Error('--agent requires codex or claude');
                    hasAgent = true;
                    break;
                case '--project':
                    if (cmd !== 'benchmark' && cmd !== 'compare') throw new Error('--project is only supported by benchmark or skill-version compare');
                    hasProject = true;
                    break;
                case '--reference-skill':
                    if (cmd !== 'compare') throw new Error('--reference-skill is only supported by compare');
                    hasReference = true;
                    break;
            }
        } else if (!isHelp(arg)) {
            if (arg.startsWith('-')) throw new Error(`unknown flag ${JSON.stringify(arg)}; run \`skill-eval ${cmd} --help\``);
            throw new Error(`unexpected argument ${JSON.stringify(arg)}`);
        }
    }
    if (cmd === 'compare' && (hasReference || hasAgent || hasProject || agentConsent)) {
        if (!hasReference) throw new Error('agent comparison options require --reference-skill <directory>');
        if (!hasAgent || !hasProject) throw new Error('skill-version comparison requires both --agent and --project');
        if (hostConsent) throw new Error('--allow-host-execution is not used by agent comparison; use --allow-agent-execution');
    }
    const conflicting = selections.find(value => value !== 'all');
    if (hasAll && conflicting) throw new Error(`--all cannot be combined with --checks ${JSON.stringify(conflicting)}; choose one evaluation selection`);
}

export function run(argv: string[]): number {
    if (!argv.length || isHelp(argv[0])) {
        console.log(rootHelp);
        return 0;
    }
    if (argv[0] === '--version' || argv[0] === '-v') {
        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {version: string};
        console.log(`skill-eval ${pkg.version}`);
        return 0;
    }
    if (argv[0] === 'help') {
        const topic = argv[1];
        if (topic && topic !== 'security' && !commands.has(topic)) throw new Error(`unknown help topic ${JSON.stringify(topic)}`);
        process.stdout.write(commandHelp(topic));
        return 0;
    }
    let args = [...argv];
    if (args[0] === 'security') {
        if (isHelp(args[1])) {
            process.stdout.write(commandHelp('security'));
            return 0;
        }
        if (args[1] !== 'scan') throw new Error(`unsupported security command ${JSON.stringify(args[1] ?? '')}; use \`skill-eval security scan <path>\``);
        args = ['security-scan', ...args.slice(2)];
    } else if (!commands.has(args[0])) {
        throw new Error(`unknown command ${JSON.stringify(args[0])}; run \`skill-eval --help\``);
    }
    const cmd = args[0];
    if (isHelp(args[1])) {
        process.stdout.write(commandHelp(cmd));
        return 0;
    }
    if (!args[1] || args[1].startsWith('-')) throw new Error(`${cmd} requires a skill path; run \`skill-eval ${cmd} --help\``);
    if (cmd === 'validate-archive') {
        if (args.length !== 2) throw new Error('validate-archive requires one zip path');
        statSync(args[1]);
        try {
            validateArchive(args[1]);
            console.log('archive entries are safe');
            return 0;
        } catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
            return 1;
        }
    }
    validateArgs(args);
    if (args.slice(2).some(isHelp)) {
        process.stdout.write(commandHelp(cmd));
        return 0;
    }
    try {
        statSync(args[1]);
    } catch (error) {
        throw new Error(`skill path ${JSON.stringify(args[1])} is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    return runEngine(args);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
    try {
        process.exitCode = run(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 2;
    }
}
