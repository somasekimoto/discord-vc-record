import { expect, onTestFinished, test } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('index: 実エントリポイントの起動・操作配線・正常終了を通信なしで確認する', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'index-boot-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  // 前回の再起動で文字起こしされないまま残ったセッション(PCM のみ)と、アップロードだけ失敗したセッション
  const recordings = join(cwd, 'recordings');
  await mkdir(join(recordings, 'interrupted-1'), { recursive: true });
  await writeFile(join(recordings, 'interrupted-1', 'u1.pcm'), 'xx');
  await mkdir(join(recordings, 'upload-failed-1'));
  await writeFile(join(recordings, 'upload-failed-1', 'u1.pcm'), 'xx');
  await writeFile(join(recordings, 'upload-failed-1', 'transcript.json'), '{}');
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    '--experimental-test-module-mocks', fileURLToPath(new URL('./index-boot-child.mts', import.meta.url)),
  ], {
    cwd, timeout: 15000,
    env: { PATH: process.env.PATH, DISCORD_TOKEN: 'local-fake-token', RECORDINGS_DIR: recordings, RECORDINGS_RETENTION_DAYS: '0', AUTO_STOP_EMPTY_SEC: '60', RECORD_PROMPT_CHANNEL_IDS: 'voice' },
  });
  expect(stdout).toMatch(/logged in as local-fake/);
  expect(stdout).toMatch(/index-boot-verified/);
  expect(stdout).toMatch(/shutting down/);
  expect(stdout).toMatch(/fake-client-destroyed/);
  // 起動時に未処理セッションを検知してログに出す(アップロードだけ失敗したものは reupload.ts の対象なので出さない)
  expect(stderr).toMatch(/未処理の録音セッションが 1 件あります/);
  expect(stderr).toMatch(/interrupted-1 \(session\.json なし/);
  expect(stderr).not.toMatch(/upload-failed-1/);
});
