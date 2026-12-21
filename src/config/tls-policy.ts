export function unsafeTlsEnvironment(env: NodeJS.ProcessEnv = process.env): 'node' | 'npm' | undefined {
  const entries = Object.entries(env);
  if (entries.some(([key, value]) => key.toUpperCase() === 'NODE_TLS_REJECT_UNAUTHORIZED' && value === '0')) return 'node';
  if (entries.some(([key, value]) => key.toUpperCase() === 'NPM_CONFIG_STRICT_SSL' && value?.trim().toLowerCase() === 'false')) return 'npm';
}

export function tlsRemediation(issue: NonNullable<ReturnType<typeof unsafeTlsEnvironment>>): string {
  return issue === 'node' ? 'Remove NODE_TLS_REJECT_UNAUTHORIZED=0 and restart NightShift.'
    : 'Remove the npm_config_strict_ssl override or set it to true and restart NightShift.';
}

export class UnsafeTlsConfiguration extends Error {
  constructor(remediation: string) {
    super(`TLS certificate verification is disabled. ${remediation}`);
  }
}

export function requireSafeTls(env: NodeJS.ProcessEnv = process.env): void {
  const issue = unsafeTlsEnvironment(env);
  if (issue) throw new UnsafeTlsConfiguration(tlsRemediation(issue));
}
