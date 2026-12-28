import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

// A bare /api request still works against the serving daemon, so nothing but this notices one that ignores the active backend.
const ROOT = join(import.meta.dirname, '../../src/pwa');
const EXCLUDED = new Set(['net', 'vendor']);
const BARE = /^\/(api|ws)(\/|$|\?)/;
const ATTR = /\b(src|href|action)=["']?\/(api|ws)\//;

function pwaFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return dir === ROOT && EXCLUDED.has(e.name) ? [] : pwaFiles(path);
    return e.name.endsWith('.js') ? [path] : [];
  });
}

function literalText(n: ts.Node): string | undefined {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  if (ts.isTemplateExpression(n)) return n.head.text;
  return undefined;
}

function templateTexts(n: ts.Node): string[] {
  if (ts.isNoSubstitutionTemplateLiteral(n)) return [n.text];
  if (ts.isTemplateExpression(n)) return [n.head.text, ...n.templateSpans.map((s) => s.literal.text)];
  return [];
}

const isLocationHost = (n: ts.Node) =>
  ts.isPropertyAccessExpression(n) && n.expression.getText() === 'location' && /^host(name)?$/.test(n.name.text);

const isConcat = (x: ts.Node): x is ts.BinaryExpression =>
  ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken;

// The operands of a whole `+` chain, or none when `n` is not its outermost node.
function concatParts(n: ts.Node): ts.Node[] {
  if (!isConcat(n) || isConcat(n.parent)) return [];
  const parts: ts.Node[] = [];
  const flatten = (x: ts.Node) => {
    if (isConcat(x)) { flatten(x.left); flatten(x.right); } else parts.push(x);
  };
  flatten(n);
  return parts;
}

// A URL taking `location.host` as its authority: `${scheme}://${location.host}` or a `+` concat.
function hostUrl(n: ts.Node): boolean {
  if (ts.isTemplateExpression(n)) {
    return n.templateSpans.some((s) => isLocationHost(s.expression)) && templateTexts(n).some((t) => t.includes('//'));
  }
  const parts = concatParts(n);
  return parts.some(isLocationHost) && parts.some((p) => (literalText(p) ?? '').includes('//'));
}

function startsBare(n: ts.Node): boolean {
  const lead = concatParts(n)[0] ?? n;
  return BARE.test(literalText(lead) ?? '');
}

// Where a bare literal or `+` chain is used as a URL rather than handed to apiFetch/apiUrl/wsUrl.
function usedAsUrl(lit: ts.Node): boolean {
  const p = lit.parent;
  if (ts.isCallExpression(p) && p.arguments[0] === lit) return /^(window\.|globalThis\.)?fetch$/.test(p.expression.getText());
  if (ts.isNewExpression(p) && p.arguments?.[0] === lit) return /^(window\.)?(WebSocket|EventSource)$/.test(p.expression.getText());
  if (ts.isBinaryExpression(p) && p.right === lit) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  if (ts.isVariableDeclaration(p) || ts.isReturnStatement(p)) return true;
  if (ts.isArrowFunction(p) && p.body === lit) return true;
  if (ts.isPropertyAssignment(p) && p.initializer === lit) return /^(url|src|href)$/i.test(p.name.getText());
  return false;
}

function bareApiUses(source: string, file = 'x.js'): { line: number; text: string }[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const hits: { line: number; text: string }[] = [];
  const hit = (n: ts.Node) => hits.push({ line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, text: n.getText().split('\n')[0]! });
  const visit = (n: ts.Node) => {
    if (startsBare(n) && usedAsUrl(n)) hit(n);
    else if (templateTexts(n).some((t) => ATTR.test(t)) || (ts.isStringLiteral(n) && ATTR.test(n.text))) hit(n);
    else if (hostUrl(n)) hit(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

describe('PWA requests go through the net layer', () => {
  it('no bare /api or /ws URL and no location.host socket outside src/pwa/net/', () => {
    const offenders = pwaFiles(ROOT).flatMap((f) =>
      bareApiUses(readFileSync(f, 'utf8'), f).map((h) => `src/pwa/${relative(ROOT, f)}:${h.line}: ${h.text}`));
    expect(offenders, 'route these through apiFetch / apiUrl / wsUrl from src/pwa/net/backend.js').toEqual([]);
  });

  it('flags each shape a bare request has taken, and leaves comments and net-layer calls alone', () => {
    const bad = [
      'fetch(`/api/sessions/${id}/seen`, { method: "POST" });',
      "fetch('/api/files?q=x');",
      "new WebSocket('/ws/notifications');",
      'const diagramUrl = (j) => `/api/work/jobs/${j.id}/diagram.svg`;',
      "img.src = '/api/screenshots/a.png';",
      'const u = `/api/work/jobs/${id}`;',
      'function u() { return `/api/x/${id}`; }',
      'const html = `<img src="/api/screenshots/${n}">`;',
      'new WebSocket(`${scheme}://${location.host}/ws/sessions/${id}`);',
      "const u = scheme + '://' + location.host + '/ws/notifications';",
      "fetch('/api/sessions/' + id + '/seen');",
      "const u = '/api/files?q=' + q;",
    ];
    for (const src of bad) expect(bareApiUses(src), src).toHaveLength(1);

    const fine = [
      'apiFetch(`/api/sessions/${id}/seen`, { method: "POST" });',
      'const u = apiUrl(`/api/work/jobs/${id}/diagram.svg`);',
      "new WebSocket(wsUrl('/ws/notifications'));",
      "call('/api/update');",
      "apiFetch('/api/sessions/' + id + '/seen');",
      '// fetch(`/api/sessions/${id}`) used to be here',
      "/* const u = '/api/x'; */",
      "const key = location.host || 'default';",
      "if (path === '/api/info') go();",
    ];
    for (const src of fine) expect(bareApiUses(src), src).toEqual([]);
  });
});
