import assert from 'node:assert/strict';
import test from 'node:test';
import { createDialogStore, sentenceCase } from './dialog-store.ts';

test('button labels are sentence case, never Android all-caps', () => {
  assert.equal(sentenceCase('APAGAR GRAVAÇÃO'), 'Apagar gravação');
  assert.equal(sentenceCase('Abrir Conexões'), 'Abrir Conexões');
  assert.equal(sentenceCase('OK'), 'Ok');
  assert.equal(sentenceCase('  Cancelar '), 'Cancelar');
  assert.equal(sentenceCase('±8'), '±8');
});

test('dialogs queue in order and resolve with the chosen action', async () => {
  const store = createDialogStore();
  const pressed: string[] = [];
  const first = store.show({ title: 'Apagar?', actions: [{ label: 'Cancelar', style: 'cancel' }, { label: 'Apagar', style: 'destructive', onPress: () => pressed.push('apagar') }] });
  const second = store.show({ title: 'Aviso' });
  assert.deepEqual(store.getState().dialogs.map(d => d.title), ['Apagar?', 'Aviso']);
  assert.deepEqual(store.getState().dialogs[1].actions, [{ label: 'Fechar', style: 'cancel' }]);
  store.answer(store.getState().dialogs[0].id, 1);
  assert.equal(await first, 1);
  assert.deepEqual(pressed, ['apagar']);
  store.answer(store.getState().dialogs[0].id, -1);
  assert.equal(await second, -1);
  assert.equal(store.getState().dialogs.length, 0);
});

test('dismissing runs the cancel action; answering twice is ignored', async () => {
  const store = createDialogStore();
  let canceled = 0;
  const done = store.show({ title: 'x', actions: [{ label: 'Manter', style: 'cancel', onPress: () => { canceled++; } }, { label: 'Trocar', style: 'primary' }] });
  const id = store.getState().dialogs[0].id;
  store.answer(id, -1);
  store.answer(id, 1);
  assert.equal(await done, -1);
  assert.equal(canceled, 1);
});

test('toast with an undo action: acting runs it once; a newer toast replaces the old one', () => {
  const store = createDialogStore();
  let undone = 0;
  const close = store.toast({ message: 'Exemplo carregado', actionLabel: 'DESFAZER', onAction: () => { undone++; } });
  const toast = store.getState().toast!;
  assert.equal(toast.actionLabel, 'Desfazer');
  store.dismissToast(toast.id, true);
  store.dismissToast(toast.id, true);
  assert.equal(undone, 1);
  close();
  store.toast({ message: 'a' });
  const closeOld = store.toast({ message: 'b' });
  assert.equal(store.getState().toast?.message, 'b');
  closeOld();
  assert.equal(store.getState().toast, null);
});

test('host registration decides between the app dialog and the system fallback', () => {
  const store = createDialogStore();
  assert.equal(store.hasHost(), false);
  const detach = store.attachHost();
  assert.equal(store.hasHost(), true);
  detach();
  assert.equal(store.hasHost(), false);
});
