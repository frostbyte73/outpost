// Mockups (docs/design/project-planning.md D15): HTML screens built only from the project's tokens,
// one <section data-state> per state. The daemon owns _tokens.css, renders one state at a time, and
// checks a mockup reaches colour and type only through the tokens.

export const TOKENS_CSS = 'mockups/_tokens.css';
export const TOKENS_LINK = /<link\b[^>]*\bhref=["']_tokens\.css["'][^>]*>/gi;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const cssIdent = (path: string[]) => `--${path.join('-').replace(/[^A-Za-z0-9_-]/g, '-')}`;

function cssValue(value: Json, type: string | undefined): string {
  if (typeof value === 'string') {
    const alias = value.match(/^\{([^}]+)\}$/);
    return alias ? `var(${cssIdent(alias[1]!.split('.'))})` : value;
  }
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    // A font stack: quote every family but the generic keywords.
    const generic = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong']);
    return value.map((v) => (typeof v === 'string' && !generic.has(v) ? JSON.stringify(v) : String(v))).join(', ');
  }
  if (value && typeof value === 'object') {
    if (type === 'color' || 'colorSpace' in value) {
      const comps = value.components;
      if (value.colorSpace !== 'oklch' || !Array.isArray(comps) || comps.length !== 3) throw new Error('colours must be {colorSpace: "oklch", components: [L, C, H]}');
      const alpha = typeof value.alpha === 'number' ? ` / ${value.alpha}` : '';
      return `oklch(${comps.join(' ')}${alpha})`;
    }
    if ('value' in value && 'unit' in value) return `${String(value.value)}${String(value.unit)}`;
  }
  throw new Error(`can't express ${JSON.stringify(value)} as CSS`);
}

function walk(node: Json, path: string[], type: string | undefined, out: Array<[string, string]>): void {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  const t = typeof node.$type === 'string' ? node.$type : type;
  if ('$value' in node) {
    out.push([cssIdent(path), cssValue(node.$value as Json, t)]);
    return;
  }
  for (const [k, v] of Object.entries(node)) if (!k.startsWith('$')) walk(v, [...path, k], t, out);
}

/**
 * tokens.json (W3C DTCG, as design.language writes it) as CSS custom properties. color.light and
 * color.dark become one --color-<role> set that follows prefers-color-scheme.
 */
export function tokensCss(text: string): string {
  let tokens: Json;
  try { tokens = JSON.parse(text) as Json; } catch (e) { throw new Error(`tokens.json is not JSON: ${(e as Error).message}`); }
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) throw new Error('tokens.json must be an object');
  const light: Array<[string, string]> = [];
  const dark: Array<[string, string]> = [];
  const rest: Array<[string, string]> = [];
  for (const [group, node] of Object.entries(tokens)) {
    if (group.startsWith('$')) continue;
    if (group === 'color' && node && typeof node === 'object' && !Array.isArray(node)) {
      const type = typeof node.$type === 'string' ? node.$type : 'color';
      walk(node.light ?? {}, ['color'], type, light);
      walk(node.dark ?? {}, ['color'], type, dark);
      continue;
    }
    walk(node, [group], undefined, rest);
  }
  const decls = (list: Array<[string, string]>, indent: string) => list.map(([k, v]) => `${indent}${k}: ${v};`).join('\n');
  return [
    '/* Generated from tokens.json by the Outpost daemon. Do not edit. */',
    `:root {\n  color-scheme: light dark;\n${decls([...rest, ...light], '  ')}\n}`,
    dark.length ? `@media (prefers-color-scheme: dark) {\n  :root {\n${decls(dark, '    ')}\n  }\n}` : '',
  ].filter(Boolean).join('\n') + '\n';
}

export function mockupStates(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<section\b[^>]*\bdata-state=["']([^"']+)["']/gi)) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

/** The mockup with the tokens inlined: renders have no network, and a sandboxed prototype has no origin. */
export function inlineTokens(html: string, css: string | undefined): string {
  const style = `<style>${css ?? ''}</style>`;
  if (/<link\b[^>]*\bhref=["']_tokens\.css["'][^>]*>/i.test(html)) return html.replace(TOKENS_LINK, () => style);
  return html.includes('<head>') ? html.replace('<head>', () => `<head>${style}`) : style + html;
}

/** One state of a mockup, ready to render: every other state's section hidden. */
export function stateHtml(html: string, state: string | undefined, css: string | undefined): string {
  const withTokens = inlineTokens(html, css);
  if (!state) return withTokens;
  const only = `<style>[data-state]:not([data-state="${state.replace(/["\\]/g, '')}"]){display:none!important}</style>`;
  return withTokens.includes('</head>') ? withTokens.replace('</head>', () => `${only}</head>`) : only + withTokens;
}

const COLOR_PROPS = /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|fill|stroke|box-shadow|text-shadow|text-decoration(?:-color)?|caret-color|accent-color|column-rule(?:-color)?)$/i;
const COLOR_LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;

// Declarations from <style> blocks and style="" attributes.
function declarations(html: string): Array<{ prop: string; value: string }> {
  const css = [
    ...[...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]!),
    ...[...html.matchAll(/\bstyle=(["'])([\s\S]*?)\1/gi)].map((m) => m[2]!),
  ].join(';').replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Array<{ prop: string; value: string }> = [];
  for (const m of css.matchAll(/([A-Za-z-]+)\s*:\s*([^;{}]+)/g)) {
    out.push({ prop: m[1]!.toLowerCase(), value: m[2]!.trim() });
  }
  return out;
}

/** Colour, font family and font size written as literals instead of through the tokens. */
export function literalProblems(html: string): string[] {
  const out = new Set<string>();
  for (const { prop, value } of declarations(html)) {
    if (prop.startsWith('--')) continue;
    // Only the variable's name goes: a literal in a var() fallback is still a literal.
    const bare = value.replace(/var\(\s*--[\w-]+\s*,?/g, 'var(');
    if (COLOR_PROPS.test(prop) && COLOR_LITERAL.test(bare)) out.add(`${prop}: ${value}`);
    if ((prop === 'font-family' || prop === 'font-size') && !/var\(|^(?:inherit|initial|unset|revert|1em|100%)$/.test(value)) out.add(`${prop}: ${value}`);
    if (prop === 'font' && !/var\(/.test(value) && !/^(?:inherit|initial|unset|revert)$/.test(value)) out.add(`${prop}: ${value}`);
  }
  return [...out];
}
