import { execFileSync } from 'node:child_process';
import { describe, it, expect, vi } from 'vitest';
import { renderDiagram } from '../../src/work/plan-diagram.js';
import { draftDiagramRefusal, draftDiagramSources, parseAuthorDraft } from '../../src/work/author-draft.js';

vi.mock('../../src/work/plan-diagram.js', async (orig) => {
  const actual = await orig<typeof import('../../src/work/plan-diagram.js')>();
  return { ...actual, renderDiagram: vi.fn(actual.renderDiagram) };
});

const hasD2 = (() => { try { execFileSync('d2', ['--version']); return true; } catch { return false; } })();

const file = { path: 'docs/projects/space-game/brief.md', content: '# Brief' };
const draft = (over: Record<string, unknown> = {}) => JSON.stringify({ slug: 'space-game', files: [file], summary: 's', ...over });

describe('parseAuthorDraft', () => {
  it('returns slug and files for a valid draft', () => {
    expect(parseAuthorDraft('project.shape', draft())).toEqual({ slug: 'space-game', files: [file] });
  });

  it('refuses non-string, non-JSON and array output', () => {
    for (const out of [{ slug: 'x' }, 'nope', '[]', 'null']) {
      expect(parseAuthorDraft('project.shape', out)).toBe('output must be a JSON object string');
    }
  });

  it('requires a slug and well-formed files', () => {
    expect(parseAuthorDraft('project.shape', draft({ slug: undefined }))).toBe('slug (string) required');
    for (const files of [undefined, 'x', [{ path: 'a' }], [{ path: 1, content: '' }]]) {
      expect(parseAuthorDraft('project.shape', draft({ files }))).toBe('files must be [{path, content}] strings');
    }
  });

  it('refuses a draft with no files', () => {
    expect(parseAuthorDraft('project.shape', draft({ files: [] }))).toBe('files must hold at least one file');
  });

  it('refuses paths outside the project folder', () => {
    for (const path of ['docs/projects/other/brief.md', 'docs/projects/space-game/../../src/a.ts', '/etc/passwd', 'src/a.ts', 'scripts/fitness/x.sh']) {
      const r = parseAuthorDraft('project.shape', draft({ files: [{ path, content: '' }] }));
      expect(r).toBe(`path not allowed for project.shape: ${path}`);
    }
  });

  it('lets arch.design write fitness checks only at the top level', () => {
    for (const path of ['scripts/fitness/layering.sh', '.github/workflows/fitness.yml']) {
      expect(parseAuthorDraft('arch.design', draft({ files: [{ path, content: '' }] }))).not.toBeTypeOf('string');
    }
    const bad = 'scripts/fitness/sub/x.sh';
    expect(parseAuthorDraft('arch.design', draft({ files: [{ path: bad, content: '' }] }))).toBe(`path not allowed for arch.design: ${bad}`);
  });

  it('passes extra fields through untouched', () => {
    const r = parseAuthorDraft('project.shape', draft({ clarifications: [1] }));
    expect(r).toEqual({ slug: 'space-game', files: [file] });
  });
});

describe('draftDiagramSources', () => {
  it('picks d2 fences from .md files only', () => {
    const files = [
      { path: 'docs/projects/s/a.md', content: '```d2\na -> b\n```\ntext\n```sh\nls\n```\n```d2\nc -> d\n```\n' },
      { path: 'docs/projects/s/b.json', content: '```d2\nx -> y\n```' },
    ];
    expect(draftDiagramSources(files)).toEqual(['a -> b', 'c -> d']);
  });
});

describe('draftDiagramRefusal', () => {
  it('names the diagram and file of a refused block', async () => {
    const files = [{ path: 'docs/projects/space-game/architecture.md', content: '```d2\nx: @f\n```\n' }];
    expect(await draftDiagramRefusal(files)).toMatch(/^diagram 1 in docs\/projects\/space-game\/architecture\.md: /);
  });

  it('is null with no diagrams', async () => {
    expect(await draftDiagramRefusal([file])).toBeNull();
  });

  it.skipIf(!hasD2)('names a block d2 cannot compile', async () => {
    const files = [{ path: 'docs/projects/space-game/architecture.md', content: '```d2\na ->\n```\n' }];
    expect(await draftDiagramRefusal(files)).toMatch(/^diagram 1 in docs\/projects\/space-game\/architecture\.md: ./);
  });

  it('accepts a diagram when d2 is not installed', async () => {
    vi.mocked(renderDiagram).mockRejectedValueOnce(Object.assign(new Error('spawn d2 ENOENT'), { code: 'ENOENT' }));
    const files = [{ path: 'docs/projects/space-game/architecture.md', content: '```d2\na -> b\n```\n' }];
    expect(await draftDiagramRefusal(files)).toBeNull();
  });
});
