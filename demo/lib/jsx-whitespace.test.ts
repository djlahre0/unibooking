import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Next's compiler (SWC, as bundled with Next 16) drops the LEADING space of a
 * JSX text node when that text BOTH spans several lines AND contains an HTML
 * entity such as `&apos;`:
 *
 *     <strong>Saved on this device.</strong> These credentials sit in this
 *     browser&apos;s localStorage.
 *
 * renders as "Saved on this device.These credentials…". The unit tests cannot
 * see it: Vitest compiles JSX with esbuild, which keeps the space. So the
 * pattern itself is checked here, against the source. (A trailing space, and
 * single-line text, are unaffected.)
 *
 * The fix is always the same: write that space as `{' '}`.
 */
const APP_DIR = join(__dirname, '..', 'app');
const ENTITY = /&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i;

function tsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) tsxFiles(path, out);
    else if (entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx')) out.push(path);
  }
  return out;
}

/** JSX text whose leading space is significant (it is on the same line as the
 *  element before it, so JSX keeps it) and that the compiler would drop. */
export function riskyJsxText(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const raw = node.getFullText(file);
      if (raw.includes('\n') && ENTITY.test(raw)) {
        if (/^[ \t]+[^\s]/.test(raw)) {
          const { line } = file.getLineAndCharacterOfPosition(node.getFullStart());
          found.push(`${fileName}:${line + 1}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('JSX text the production compiler would run together', () => {
  it('recognises the pattern', () => {
    const bad = "const X = () => (\n  <p>\n    <b>a</b> it&apos;s\n    here\n  </p>\n);";
    const good = "const X = () => (\n  <p>\n    <b>a</b>{' '}\n    it&apos;s\n    here\n  </p>\n);";
    expect(riskyJsxText('x.tsx', bad)).toHaveLength(1);
    expect(riskyJsxText('x.tsx', good)).toEqual([]);
  });

  it("has no multi-line text with an HTML entity that starts with a space (write it as {' '})", () => {
    const offenders = tsxFiles(APP_DIR).flatMap((path) =>
      riskyJsxText(relative(join(APP_DIR, '..'), path), readFileSync(path, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
