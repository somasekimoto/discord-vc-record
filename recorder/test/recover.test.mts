/**
 * recover.ts(CLI)の統合テスト。ffmpeg が必要。
 *
 * 停止時に残した session.json と PCM だけから、別プロセスの recover.ts が
 * 通常の停止と同じ時系列の議事録(transcript.json / transcript.md / mixed.m4a)を作れることを確かめる。
 * STT_PROVIDER=local(未実装で throw)にして外部 API は呼ばず、WEB_BASE_URL 未設定でアップロードもしない。
 */
import { assert, expect, onTestFinished, test } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Minutes } from '../src/types.ts';
import { writeSessionRecord } from '../src/session-record.ts';
import { BYTES_PER_SEC, tonePcm } from './helpers.mts';

const RECOVER = fileURLToPath(new URL('../src/recover.ts', import.meta.url));
const SESSION_ID = '111111111111111111-222222222222222222-abc123';
const T0 = Date.UTC(2026, 11, 1, 1, 0, 0);

function runRecover(base: string, sessionId: string) {
  return promisify(execFile)(process.execPath, [RECOVER, sessionId], {
    // dotenv は cwd の .env を読む。開発者の実 .env(OpenAI キー・アップロード先)を拾わないよう一時ディレクトリで動かす
    cwd: base,
    timeout: 50_000,
    env: { PATH: process.env.PATH, RECORDINGS_DIR: base, STT_PROVIDER: 'local' },
  }).then(
    (r) => ({ code: 0, ...r }),
    (err) => ({ code: err.code as number, stdout: err.stdout as string, stderr: err.stderr as string }),
  );
}

async function makeBase() {
  const base = await mkdtemp(join(tmpdir(), 'recover-test-'));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  return base;
}

test('recover.ts: session.json があれば中断セッションを時系列の議事録まで作り直す', async () => {
  const base = await makeBase();
  const dir = join(base, SESSION_ID);
  await mkdir(dir);
  await writeFile(join(dir, '111.pcm'), tonePcm(2));
  await writeFile(join(dir, '222.pcm'), tonePcm(1, 880));
  await writeSessionRecord({
    id: SESSION_ID, guildId: '111111111111111111', channelId: '222222222222222222', channelName: 'general-vc',
    startedByUserId: '111', startedAt: T0, endedAt: T0 + 60_000, dir,
    participants: [
      { userId: '111', displayName: 'Alice', joinedAt: T0, leftAt: T0 + 60_000 },
      { userId: '222', displayName: 'Bob', joinedAt: T0, leftAt: T0 + 60_000 },
    ],
  }, [
    { userId: '111', displayName: 'Alice', utterances: [
      { startedAt: T0 + 1000, endedAt: T0 + 2000, byteStart: 0, byteEnd: BYTES_PER_SEC },
      { startedAt: T0 + 5000, endedAt: T0 + 6000, byteStart: BYTES_PER_SEC, byteEnd: BYTES_PER_SEC * 2 },
    ] },
    { userId: '222', displayName: 'Bob', utterances: [
      { startedAt: T0 + 3000, endedAt: T0 + 4000, byteStart: 0, byteEnd: BYTES_PER_SEC },
    ] },
  ]);

  const { code, stdout } = await runRecover(base, SESSION_ID);

  // アップロード未設定なので終了コードは 1(transcript は作られる)
  expect(code).toBe(1);
  expect(stdout).toMatch(/timeline=true/);
  const minutes = JSON.parse(await readFile(join(dir, 'transcript.json'), 'utf8')) as Minutes;
  expect(minutes.sessionId).toBe(SESSION_ID);
  expect(minutes.startedAt).toBe(T0);
  expect(minutes.channelName).toBe('general-vc');
  assert(minutes.utterances);
  expect(minutes.utterances.map((u) => `${u.displayName}@${u.startedAt - T0}`)).toStrictEqual(['Alice@1000', 'Bob@3000', 'Alice@5000']);
  const markdown = await readFile(join(dir, 'transcript.md'), 'utf8');
  expect(markdown).toMatch(/\*\*\[0:03\] Bob\*\*:/);
  expect(markdown).not.toMatch(/話者別（時刻情報なし）/);
  expect((await stat(join(dir, 'mixed.m4a'))).size).toBeGreaterThan(0);
  // アップロードしていないので PCM は消さない(reupload.ts の前提を崩さない)
  expect((await stat(join(dir, '111.pcm'))).size).toBeGreaterThan(0);

  // transcript.json ができた後は中断セッション扱いしない(二重の文字起こし・課金を防ぐ)
  const again = await runRecover(base, SESSION_ID);
  expect(again.code).toBe(1);
  expect(again.stderr).toMatch(/reupload\.ts/);
});

test('recover.ts: session.json が無くても話者別(時刻情報なし)で文字起こしまで進める', async () => {
  const base = await makeBase();
  const dir = join(base, SESSION_ID);
  await mkdir(dir);
  await writeFile(join(dir, '111.pcm'), tonePcm(1));

  const { code, stderr } = await runRecover(base, SESSION_ID);

  expect(code).toBe(1);
  expect(stderr).toMatch(/session\.json が無いため/);
  const markdown = await readFile(join(dir, 'transcript.md'), 'utf8');
  expect(markdown).toMatch(/## 話者別（時刻情報なし）/);
});

test('recover.ts: 引数なしは使い方を出して失敗する', async () => {
  const base = await makeBase();
  const { code, stderr } = await runRecover(base, '');
  expect(code).toBe(1);
  expect(stderr).toMatch(/usage: node src\/recover\.ts <sessionId>/);
});
