import { normalizeFileChanges } from '../agent/file-change';
import type { ToolEntry } from './run-state';

const HEADER_SUMMARY_MAX = 80;
const BODY_FIELD_MAX = 600;
const OUTPUT_MAX = 1200;
/**
 * Cumulative cap on a tool's full body markdown (input + output + code fences
 * + headers). Even with per-field caps, pathological tools (many input
 * fields + maxed-out output) can stack to multi-KB bodies which, multiplied
 * across panels, push the card past Feishu's per-element size limit. This
 * is the last belt across the whole rendered body string.
 */
const BODY_TOTAL_MAX = 2500;

export function toolHeaderText(tool: ToolEntry): string {
  const icon = tool.status === 'done' ? '✅' : tool.status === 'error' ? '❌' : '⏳';
  let summary = summarizeInput(tool.name, tool.input);
  if (!summary && tool.name === 'file_change' && tool.writtenFiles && tool.writtenFiles.length > 0) {
    summary = summarizeFilePaths(tool.writtenFiles);
  }
  return summary ? `${icon} **${tool.name}** — ${summary}` : `${icon} **${tool.name}**`;
}

export function toolBodyMd(tool: ToolEntry): string {
  const parts: string[] = [];
  const inputMd = renderInput(tool);
  if (inputMd) parts.push(inputMd);

  if (tool.output) {
    const truncated = truncate(tool.output, OUTPUT_MAX);
    if (tool.status === 'error') {
      parts.push(`**Error**\n\`\`\`\n${truncated}\n\`\`\``);
    } else if (tool.name === 'Bash') {
      parts.push(renderBashOutput(truncated));
    } else {
      parts.push(`**Output**\n\`\`\`\n${truncated}\n\`\`\``);
    }
  } else if (tool.status === 'running') {
    parts.push('_运行中…_');
  }

  const body = parts.join('\n\n');
  if (body.length <= BODY_TOTAL_MAX) return body;
  return `${body.slice(0, BODY_TOTAL_MAX)}…\n\n_（body 已截断,完整内容查 \`/doctor\` 或日志）_`;
}

function summarizeInput(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const rec = input as Record<string, unknown>;
  const pick = (key: string, max = HEADER_SUMMARY_MAX): string => {
    const v = rec[key];
    if (typeof v !== 'string') return '';
    const oneLine = v.replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
  };
  switch (name) {
    case 'Bash':
    case 'run_command':
      return pick('command') || pick('CommandLine');
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
    case 'read_file':
    case 'view_file':
    case 'write_file':
    case 'edit_file':
    case 'write_to_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'sed_file':
    case 'notebook_edit':
      return shortenPath(
        pick('file_path') || pick('Path') || pick('TargetFile') || pick('notebook_path') || pick('path'),
      );
    case 'Grep':
    case 'grep_search': {
      const pat = pick('pattern', 40) || pick('Query', 40);
      const path = pick('path', 30) || pick('SearchPath', 30);
      return path ? `${pat} in ${shortenPath(path)}` : pat;
    }
    case 'Glob':
    case 'find_by_name':
      return pick('pattern') || pick('Pattern');
    case 'list_dir':
      return shortenPath(pick('DirectoryPath') || pick('path'));
    case 'WebFetch':
      return pick('url');
    case 'WebSearch':
      return pick('query', 60);
    case 'Agent':
    case 'Task':
    case 'invoke_subagent':
      return pick('Role') || pick('description') || pick('subagent_type') || pick('Prompt', 60);
    case 'file_change': {
      const paths = normalizeFileChanges(rec.changes).map((change) =>
        change.path.replace(/\s+/g, ' ').trim(),
      );
      if (paths.length === 0) return pick('file_path') || pick('path');
      return summarizeFilePaths(paths);
    }
    default:
      return (
        pick('command') ||
        pick('CommandLine') ||
        pick('file_path') ||
        pick('Path') ||
        pick('TargetFile') ||
        pick('path') ||
        pick('query') ||
        pick('Query') ||
        pick('title')
      );
  }
}

function renderInput(tool: ToolEntry): string {
  const input = tool.input;
  if (!input || typeof input !== 'object') return '';
  const rec = input as Record<string, unknown>;
  const str = (k: string): string => (typeof rec[k] === 'string' ? rec[k] as string : '');

  switch (tool.name) {
    case 'Bash':
    case 'run_command': {
      const cmd = str('command') || str('CommandLine');
      return cmd ? `**Command**\n\`\`\`bash\n${truncate(cmd, BODY_FIELD_MAX)}\n\`\`\`` : '';
    }
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
    case 'read_file':
    case 'view_file':
    case 'write_file':
    case 'edit_file':
    case 'write_to_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'sed_file':
    case 'notebook_edit': {
      const fp = str('file_path') || str('Path') || str('TargetFile') || str('notebook_path') || str('path');
      return fp ? `**File** \`${fp}\`` : '';
    }
    case 'invoke_subagent': {
      const role = str('Role') || str('subagent_type');
      const prompt = str('Prompt') || str('description');
      const lines: string[] = [];
      if (role) lines.push(`**Role** \`${role}\``);
      if (prompt) lines.push(`**Task**\n${truncate(prompt, BODY_FIELD_MAX)}`);
      return lines.join('\n');
    }
    case 'file_change': {
      const normalized = normalizeFileChanges(rec.changes);
      if (normalized.length === 0) return '';
      const lines = normalized.slice(0, 20).map((change) => `- \`${change.path}\` (${change.kind})`);
      if (normalized.length > 20) lines.push(`- _…另有 ${normalized.length - 20} 个文件_`);
      return lines.join('\n');
    }
    case 'Grep': {
      const lines: string[] = [];
      if (str('pattern')) lines.push(`**Pattern** \`${str('pattern')}\``);
      if (str('path')) lines.push(`**Path** \`${str('path')}\``);
      return lines.join('\n');
    }
    case 'WebFetch':
      return str('url') ? `**URL** ${str('url')}` : '';
    case 'WebSearch':
      return str('query') ? `**Query** \`${truncate(str('query'), BODY_FIELD_MAX)}\`` : '';
    default:
      return '';
  }
}

function renderBashOutput(out: string): string {
  // Some agents wrap stdout/stderr in xml-like tags; keep simple and just dump.
  return `**Output**\n\`\`\`\n${out}\n\`\`\``;
}

function summarizeFilePaths(paths: readonly string[]): string {
  const first = paths[0]!;
  const raw = paths.length === 1
    ? shortenPath(first)
    : `${shortenPath(first)} 等 ${paths.length} 个文件`;
  return truncate(raw, HEADER_SUMMARY_MAX);
}

function shortenPath(p: string): string {
  return p;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
