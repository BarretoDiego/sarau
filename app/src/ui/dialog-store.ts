/**
 * Fila dos diálogos e avisos do app (achado #25): lógica pura, sem React Native, para testar com
 * `node --test`. A interface fica em `dialog.tsx` (`DialogHost`, `showDialog`, `confirmDialog`…).
 */

export type DialogActionStyle = 'default' | 'cancel' | 'destructive' | 'primary';
export type DialogAction = { label: string; style?: DialogActionStyle; onPress?: () => void };
export type DialogOptions = {
  title: string;
  message?: string;
  /** Em ordem de leitura; o último costuma ser a ação principal. Padrão: um botão "Fechar". */
  actions?: DialogAction[];
  /** Tocar fora / voltar do Android fecha como "cancelar" (padrão: sim). */
  dismissable?: boolean;
};
export type DialogRequest = DialogOptions & { id: number; actions: DialogAction[]; resolve: (index: number) => void };

export type ToastOptions = { message: string; actionLabel?: string; onAction?: () => void; durationMs?: number };
export type ToastRequest = ToastOptions & { id: number };

type State = { dialogs: DialogRequest[]; toast: ToastRequest | null };

/** Rótulos em caixa de frase ("Apagar gravação", não "APAGAR GRAVAÇÃO"). */
export function sentenceCase(label: string): string {
  const trimmed = label.trim();
  if (!trimmed || trimmed !== trimmed.toUpperCase() || !/\p{L}/u.test(trimmed)) return trimmed;
  const lower = trimmed.toLocaleLowerCase('pt-BR');
  return lower.charAt(0).toLocaleUpperCase('pt-BR') + lower.slice(1);
}

export function createDialogStore() {
  let state: State = { dialogs: [], toast: null };
  let next = 1;
  let hosts = 0;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach(listener => listener());
  const set = (patch: Partial<State>) => { state = { ...state, ...patch }; emit(); };

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Conta os `DialogHost` montados; sem nenhum, `dialog.tsx` cai no `Alert` do sistema. */
    attachHost() {
      hosts++;
      return () => { hosts = Math.max(0, hosts - 1); };
    },
    hasHost: () => hosts > 0,
    /** Enfileira; resolve com o índice da ação tocada, ou -1 quando fechado sem escolher. */
    show(options: DialogOptions): Promise<number> {
      return new Promise(resolve => {
        const actions = (options.actions?.length ? options.actions : [{ label: 'Fechar', style: 'cancel' as const }])
          .map(action => ({ ...action, label: sentenceCase(action.label) }));
        set({ dialogs: [...state.dialogs, { ...options, actions, id: next++, resolve }] });
      });
    },
    /** Fecha o diálogo `id` (o da frente) com a ação `index` (-1 = cancelar/fora). */
    answer(id: number, index: number) {
      const dialog = state.dialogs.find(d => d.id === id);
      if (!dialog) return;
      set({ dialogs: state.dialogs.filter(d => d.id !== id) });
      const resolved = index < 0 ? dialog.actions.findIndex(a => a.style === 'cancel') : index;
      if (resolved >= 0) dialog.actions[resolved]?.onPress?.();
      dialog.resolve(index);
    },
    toast(options: ToastOptions): () => void {
      const id = next++;
      set({ toast: { ...options, actionLabel: options.actionLabel && sentenceCase(options.actionLabel), id } });
      return () => { if (state.toast?.id === id) set({ toast: null }); };
    },
    dismissToast(id: number, acted = false) {
      const toast = state.toast;
      if (!toast || toast.id !== id) return;
      set({ toast: null });
      if (acted) toast.onAction?.();
    },
  };
}

export type DialogStore = ReturnType<typeof createDialogStore>;

/** A fila única do app. */
export const dialogStore = createDialogStore();
