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
