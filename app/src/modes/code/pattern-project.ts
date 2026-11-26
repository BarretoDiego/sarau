import { childPatterns, type Pattern } from '../../code/ast.ts';
import { printCode } from '../../code/print.ts';

export const DEFAULT_CODE_CPS = 0.5;

/** The graph represents the pattern tree, so an explicit project tempo needs its own line. */
export function sourceForGraph(pattern: Pattern, explicitCps?: number): string {
  const expression = printCode(pattern);
  return explicitCps === undefined ? expression : `setcps(${explicitCps})\n${expression}`;
}

export function describePatternOutput(pattern: Pattern | null): string | null {
  if (!pattern) return null;
  const banks = new Set<number>();
  let hasPreviewOutput = false;
  const visit = (node: Pattern, bank?: number | null) => {
    if (node.type === 'output') {
      // The outer output writes the final target over all events from its child.
      const target = node.target.kind === 'pads' ? node.target.bank : null;
      visit(node.child, bank === undefined ? target : bank);
    } else if (node.type === 'atom') {
      if (bank === null) hasPreviewOutput = true;
      else banks.add(bank ?? 0);
    } else if ('child' in node) {
      if (node.child) visit(node.child, bank);
      else if (node.type === 'control' && (node.name === 's' || node.name === 'note')) {
        if (bank === null) hasPreviewOutput = true;
        else banks.add(bank ?? 0);
      }
    } else {
      childPatterns(node).forEach(child => visit(child, bank));
    }
  };
  visit(pattern);
  if (!banks.size) return hasPreviewOutput ? 'Saída em prévia visual' : null;
  if (hasPreviewOutput) return 'Pads e saídas em prévia';
  const labels = [...banks].sort((a, b) => a - b).map(bank => 'ABCDEFGH'[bank]).filter(Boolean);
  if (!labels.length) return null;
  return labels.length === 1 ? `Usa samples do banco ${labels[0]}` : `Usa samples dos bancos ${labels.join(', ')}`;
}
