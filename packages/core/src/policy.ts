import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export interface ApprovalPolicyInput {
  command?: string;
  filesChanged?: number;
  paths?: readonly string[];
  action?: string;
}

export function evaluateApprovalPolicy(input: ApprovalPolicyInput) {
  const reasons: string[] = [];
  if (/\bgit\s+push\b|\brm\s+-[rf]*r[rf]*f[rf]*\b|\brm\s+-[rf]*f[rf]*r[rf]*\b|\b(?:deploy|drop\s+table|migrate|force)\b/i.test(input.command ?? '')) {
    reasons.push('Dangerous command');
  }
  if ((input.filesChanged ?? input.paths?.length ?? 0) > 10 ||
      input.paths?.some(path => /(?:^|\/)(?:\.env(?:\.[^/]+)?(?:\/|$)|(?:migrations|infra|auth)\/)/i.test(path.replaceAll('\\', '/')))) {
    reasons.push('Large or sensitive file changes');
  }
  if (input.action === 'create_pr' || input.action === 'git_push') reasons.push('Final confirmation before PR or push');
  return { requiresApproval: reasons.length > 0, reasons };
}

const fileTools = new Set(['Read', 'Edit', 'Write', 'Glob', 'Grep']);
const sensitive = /(?:^|\/)(?:\.env[^/]*|migrations|infra|auth|\.(?:ssh|git|claude)|id_rsa(?:\.[^/]*)?|[^/]*\.(?:pem|key))(?=\/|$)/i;
const safeCommand = /^(?:npm\s+(?:test|run\s+(?:test|build|typecheck|lint))|npx\s+(?:vitest|tsc)|git\s+(?:status|diff|log)|go\s+test|cargo\s+test|vitest|tsc|pytest|ls|pwd|cat|rg|find)(?=\s|$)/;
const dangerousCommand = /\b(?:rm|git\s+push|curl|wget|sudo|chmod|chown|kill|deploy|migrate|drop\s+table)\b/i;
const unsafeOption = /(?:^|\s)(?:-(?:execdir|exec|okdir|ok|delete|fprint0?|fprintf|fls|follow|toolexec(?:=\S*)?)|--(?:pre|hostname-bin|runner|config|output|outputFile|external-diff|ext-diff|textconv|no-index|paginate|open-files-in-pager|plugin|prefix|userconfig|script-shell)(?:[=.]\S*)?)(?=\s|$)/i;

function pathIsSafe(filePath: string, root?: string): boolean {
  const path = filePath.replaceAll('\\', '/');
  if (sensitive.test(path) || path.split('/').includes('..') || path.includes('\0')) return false;
  if (!root) return true;
  if (/^(?:~|[a-z]:|\/\/)/i.test(path) || (sep === '/' && filePath.includes('\\'))) return false;
  try {
    const realRoot = realpathSync(root);
    const inside = (base: string, target: string) => {
      const name = relative(base, target);
      return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name) && !sensitive.test(name);
    };
    const target = resolve(root, path);
    if (!inside(root, target)) return false;
    // Resolve the nearest existing ancestor for writes that create new files.
    let ancestor = target;
    while (true) {
      try { return inside(realRoot, realpathSync(ancestor)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ancestor === resolve(root)) return false;
        if (lstatSync(ancestor, { throwIfNoEntry: false })) return false;
        ancestor = dirname(ancestor);
      }
    }
  } catch {
    return false;
  }
}

export function classifyToolUse(input: {
  toolName: string;
  command?: string;
  filePath?: string;
  worktreeRoot?: string;
}): { level: 'green' | 'red'; reason?: string } {
  if (fileTools.has(input.toolName)) {
    if (input.filePath?.trim() && pathIsSafe(input.filePath, input.worktreeRoot)) return { level: 'green' };
    return { level: 'red', reason: 'File tool targets a sensitive, unknown, or out-of-worktree path' };
  }
  if (input.toolName === 'Bash') {
    const command = input.command?.trim();
    if (command && !/[^\w \t./:@%+,=\-&]/.test(command) && !dangerousCommand.test(command) &&
        command.split('&&').every(part => {
          const segment = part.trim();
          if (segment.includes('&') || !safeCommand.test(segment) || unsafeOption.test(segment)) return false;
          const [program, ...args] = segment.split(/\s+/);
          if (args.some(arg => sensitive.test(arg.split('=').at(-1)!))) return false;
          if (program === 'find' && args.some(arg => /^-[LP]$/.test(arg))) return false;
          if (program === 'rg' && args.some(arg => /^-[^-]*L|^--follow$/.test(arg))) return false;
          if (!['ls', 'cat', 'rg', 'find'].includes(program)) return true;
          return args.every(arg => arg.startsWith('-') || pathIsSafe(arg, input.worktreeRoot));
        })) return { level: 'green' };
    return { level: 'red', reason: 'Shell command is outside the local development allowlist' };
  }
  return { level: 'red', reason: 'Tool is outside the local development allowlist' };
}
