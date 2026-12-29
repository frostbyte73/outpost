import { describe, it, expect } from 'vitest';
import { Allowlist, Allowlist as AllowlistCtor } from '../../src/permissions/allowlist.js';
import { PermissionConfigStore, projectRuleScope } from '../../src/storage/permission-config-store.js';
import config from '../../config/allowlist.default.json' with { type: 'json' };

const a = new Allowlist(config);
const EMPTY = { alwaysAllow: [], alwaysAllowBashPatterns: [], alwaysAllowMcpPatterns: [] };

describe('Allowlist', () => {
  it('always-allowed tools pass regardless of input', () => {
    expect(a.allows('Read', { file_path: '/etc/passwd' })).toBe(true);
    expect(a.allows('Grep', { pattern: 'x' })).toBe(true);
  });

  it('read-only bash commands pass', () => {
    expect(a.allows('Bash', { command: 'ls -la' })).toBe(true);
    expect(a.allows('Bash', { command: 'kubectl get pods -n default' })).toBe(true);
    expect(a.allows('Bash', { command: 'rg "foo" .' })).toBe(true);
  });

  it('write-ish bash commands do NOT pass', () => {
    expect(a.allows('Bash', { command: 'kubectl delete pod foo' })).toBe(false);
    expect(a.allows('Bash', { command: 'rm -rf /' })).toBe(false);
  });

  it('read-only MCP tools pass', () => {
    expect(a.allows('mcp__claude_ai_incident_io__incident_show', { id: 'INC-1' })).toBe(true);
    expect(a.allows('mcp__claude_ai_Notion__notion-fetch', { id: 'page' })).toBe(true);
  });

  it('write MCP tools do NOT pass', () => {
    expect(a.allows('mcp__claude_ai_incident_io__incident_update', { id: 'INC-1' })).toBe(false);
    expect(a.allows('mcp__claude_ai_incident_io__follow_up_create', {})).toBe(false);
    expect(a.allows('mcp__claude_ai_Slack__slack_send_message', {})).toBe(false);
  });

  it('unknown tools default to NOT allowed', () => {
    expect(a.allows('UnknownTool', {})).toBe(false);
  });
});

describe('Allowlist — project scope', () => {
  it('returns false when project rule needed but no projectCwd given', () => {
    const a = new AllowlistCtor(EMPTY);
    expect(a.allows('Bash', { command: 'kubectl delete pod x' })).toBe(false);
  });

  it('merges project rules from the store: tool name in project scope allows', () => {
    const store = new PermissionConfigStore();
    const projCwd = '/tmp/projA';
    store.replaceRules(projectRuleScope(projCwd), { ...EMPTY, alwaysAllow: ['DangerousTool'] });
    const a = new AllowlistCtor(EMPTY, { store });
    expect(a.allows('DangerousTool', {}, projCwd)).toBe(true);
    expect(a.allows('DangerousTool', {})).toBe(false); // no project cwd → no merge
  });

  it('merges project bash pattern', () => {
    const store = new PermissionConfigStore();
    const projCwd = '/tmp/projB';
    store.replaceRules(projectRuleScope(projCwd), { ...EMPTY, alwaysAllowBashPatterns: ['^kubectl delete pod '] });
    const a = new AllowlistCtor(EMPTY, { store });
    expect(a.allows('Bash', { command: 'kubectl delete pod x' }, projCwd)).toBe(true);
  });

  it('global rule wins even if project has no rules', () => {
    const a = new AllowlistCtor({ ...EMPTY, alwaysAllow: ['Read'] }, { store: new PermissionConfigStore() });
    expect(a.allows('Read', {}, '/tmp/no-such-project')).toBe(true);
  });

  it('addRule with project scope persists to the store', () => {
    const store = new PermissionConfigStore();
    const projCwd = '/tmp/projC';
    const a = new AllowlistCtor(EMPTY, { store });
    expect(a.addRule('tool', 'NewProjectTool', { project: projCwd })).toBe(true);
    expect(a.allows('NewProjectTool', {}, projCwd)).toBe(true);
    const fresh = new AllowlistCtor(EMPTY, { store });
    expect(fresh.allows('NewProjectTool', {}, projCwd)).toBe(true);
  });

  it('addRule with global scope persists only the global scope', () => {
    const store = new PermissionConfigStore();
    const a = new AllowlistCtor(EMPTY, { store });
    expect(a.addRule('tool', 'GlobalOnlyTool', 'global')).toBe(true);
    expect(a.allows('GlobalOnlyTool', {})).toBe(true);
    expect(a.allows('GlobalOnlyTool', {}, '/tmp/x')).toBe(true);
    expect(store.rules('global').alwaysAllow).toEqual(['GlobalOnlyTool']);
    expect(store.rules(projectRuleScope('/tmp/x')).alwaysAllow).toEqual([]);
  });
});
