/**
 * Ponto de entrada estável do navegador da biblioteca (DJ, Pads, Estúdio, Instrumentos).
 * Props mantidas: `targets`, `onPick`, `compact`, `preferredSource`, `acervoOnly`, `samplesOnly`; novo: `mode`.
 */
import { LibraryBrowser, type LibraryBrowserProps } from './library/LibraryBrowser';

export type { PickTarget } from './library/parts';
export type { LibraryBrowserProps } from './library/LibraryBrowser';
export { LibraryBrowser } from './library/LibraryBrowser';
export { LibrarySheet } from './library/LibrarySheet';

export function LibraryPanel(props: LibraryBrowserProps) {
  return <LibraryBrowser {...props} />;
}
