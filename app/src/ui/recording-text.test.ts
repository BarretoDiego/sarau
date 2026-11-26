import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatElapsed, isRecordingFile, recordingEndedMessage, recordingModeOf, recordingSavedMessage, spokenElapsed,
} from './recording-text.ts';

const result = { path: '/docs/recordings/sarau-dj-20261126-143005-007.wav', durationSecs: 65, bytes: 1, overruns: 0, limitReached: false };

test('elapsed time, written and spoken', () => {
  assert.equal(formatElapsed(65_400), '1:05');
  assert.equal(formatElapsed(3_725_000), '1:02:05');
  assert.equal(spokenElapsed(65_400), '1 minuto e 5 segundos');
  assert.equal(spokenElapsed(0), '0 segundos');
  assert.equal(spokenElapsed(3_600_000), '1 hora');
});

test('the saved alert mentions overruns and the WAV limit only when they happened', () => {
  assert.equal(recordingSavedMessage(result), '1:05 gravados. O arquivo fica em Ajustes → Gravações.');
  assert.match(recordingSavedMessage({ ...result, overruns: 512 }), /trechos curtos ficaram de fora/);
  assert.match(recordingSavedMessage({ ...result, limitReached: true }), /tamanho máximo/);
});

test('a recording ended by the background explains why', () => {
  const { title, message, path } = recordingEndedMessage({ reason: 'background', label: 'dj', result });
  assert.equal(title, 'Gravação encerrada');
  assert.match(message, /saiu da tela.*\(DJ\)/);
  assert.equal(path, result.path);
  assert.equal(recordingEndedMessage({ reason: 'failed', label: 'pads', path: 'x', durationSecs: 3, message: 'disco cheio.' }).path, null);
});

test('recordings list: old and new names, and the file being recorded', () => {
  assert.equal(recordingModeOf('sarau-dj-20261126-143005.wav'), 'DJ');
  assert.equal(recordingModeOf('sarau-instrumentos-20261126-143005-007.wav'), 'Instrumentos');
  assert.equal(recordingModeOf('outra.wav'), 'Gravação');
  assert.ok(isRecordingFile('file:///var/mobile/Docs/recordings/sarau%20x.wav', '/var/mobile/Docs/recordings/sarau x.wav'));
  assert.ok(!isRecordingFile('file:///var/a.wav', '/var/b.wav'));
  assert.ok(!isRecordingFile('file:///var/a.wav', null));
});

test('recordings play inside the app from their absolute path, for the whole file (#22)', async () => {
  const { recordingPreview } = await import('./recording-text.ts');
  const { previewKey } = await import('../engine/types.ts');
  const preview = recordingPreview('file:///data/user/0/app/files/recordings/sarau-dj-20261126-143005.wav', 'DJ', 65_400);
  assert.deepEqual(preview.source, { kind: 'file', path: '/data/user/0/app/files/recordings/sarau-dj-20261126-143005.wav', meta: { title: 'Gravação DJ', durationSecs: 65.4 } });
  assert.deepEqual(preview.options, { startSecs: 0, maxSecs: 67 });
  assert.equal(previewKey(preview.source), '/data/user/0/app/files/recordings/sarau-dj-20261126-143005.wav');
  assert.equal(recordingPreview('/x/a%20b.wav', 'Pads', null).options.maxSecs, 3600);
  assert.equal(recordingPreview('/x/a%20b.wav', 'Pads', null).source.kind === 'file' && recordingPreview('/x/a%20b.wav', 'Pads', null).source.path, '/x/a b.wav');
});

test('one rule for the Gravar label in every mode (#13)', async () => {
  const { recordButtonShowsLabel } = await import('./recording-text.ts');
  assert.equal(recordButtonShowsLabel(411), true, 'phone portrait');
  assert.equal(recordButtonShowsLabel(914), true, 'phone landscape');
  assert.equal(recordButtonShowsLabel(360), false, 'narrow phone');
  assert.equal(recordButtonShowsLabel(411, 1.35), false, 'large font');
  assert.equal(recordButtonShowsLabel(600, 1.35), true, 'tablet with large font');
});
