/**
 * 中断セッションの記録・検出・組み立て直しのテスト(ffmpeg 不要)。
 *
 * - SessionManager.stop が session.json を残すこと(シャットダウン・/rec stop・自動停止の共通経路)
 * - findInterruptedSessions が「PCM あり・transcript.json なし」だけを拾うこと
 * - loadInterruptedSession が session.json と実ファイルから pipeline の入力を戻すこと
 */
import { assert, expect, onTestFinished, test } from 'vitest';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'discord.js';
import { SessionManager, RecordingSession } from '../src/recorder.ts';
import { findInterruptedSessions, loadInterruptedSession } from '../src/interrupted.ts';
import { readSessionRecord, SESSION_RECORD_FILE } from '../src/session-record.ts';
import { BYTES_PER_SEC } from './helpers.mts';

const T0 = Date.UTC(2026, 11, 1, 1, 0, 0);
const SESSION_ID = '111111111111111111-222222222222222222-abc123';

async function makeBase() {
  const base = await mkdtemp(join(tmpdir(), 'interrupted-test-'));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  return base;
}

/**
 * 録音を終えた状態のセッションを作る(VC 接続はせず、PCM と発話区間だけ用意する)。
 * stop() は本物を通し、発話中のまま止めた区間の確定も含めて検証する。
 */
async function makeRecordedSession(base: string) {
  const session = new RecordingSession({
    client: new Client({ intents: [] }), baseDir: base, guildId: '111111111111111111', channelId: '222222222222222222', startedByUserId: 'u1',
  });
  session.id = SESSION_ID;
  session.dir = join(base, SESSION_ID);
  await mkdir(session.dir, { recursive: true });
  await writeFile(join(session.dir, 'u1.pcm'), Buffer.alloc(BYTES_PER_SEC * 2));
  await writeFile(join(session.dir, 'u2.pcm'), Buffer.alloc(BYTES_PER_SEC));
  session.status = 'recording';
  session.channelName = 'general-vc';
  session.startedAt = T0;
  session.participants.set('u1', { userId: 'u1', displayName: 'Alice', joinedAt: T0, leftAt: null });
  session.participants.set('u2', { userId: 'u2', displayName: 'Bob', joinedAt: T0 + 500, leftAt: null });
  session.trackStates.set('u1', {
    bytes: BYTES_PER_SEC * 2,
    utterances: [{ startedAt: T0 + 1000, endedAt: T0 + 2000, byteStart: 0, byteEnd: BYTES_PER_SEC }],
    current: { startedAt: T0 + 5000, byteStart: BYTES_PER_SEC }, // 発話中のまま停止
    streamErrors: 0,
  });
  session.trackStates.set('u2', {
    bytes: BYTES_PER_SEC,
    utterances: [{ startedAt: T0 + 3000, endedAt: T0 + 4000, byteStart: 0, byteEnd: BYTES_PER_SEC }],
    current: null,
    streamErrors: 0,
  });
  return session;
}

test('SessionManager.stop は発話区間・参加者・時刻を session.json に残す(文字起こし前の再起動に備える)', async () => {
  const base = await makeBase();
  const mgr = new SessionManager({ client: new Client({ intents: [] }), baseDir: base });
  mgr.byGuild.set('111111111111111111', await makeRecordedSession(base));

  const { summary, tracks } = await mgr.stop('111111111111111111');

  const record = await readSessionRecord(summary.dir);
  assert(record);
  const { dir: _dir, ...summaryWithoutDir } = summary;
  expect(record.summary).toStrictEqual(summaryWithoutDir);
  expect(record.summary.startedAt).toBe(T0);
  expect(record.summary.endedAt).toBeTypeOf('number');
  expect(record.tracks).toStrictEqual(tracks.map((t) => ({ userId: t.userId, displayName: t.displayName, utterances: t.utterances })));
  // 発話中のまま止めた区間も stop() で確定した状態で残る
  const alice = record.tracks.find((t) => t.userId === 'u1');
  expect(alice?.utterances.map((u) => u.startedAt)).toStrictEqual([T0 + 1000, T0 + 5000]);
  expect(alice?.utterances[1].byteEnd).toBe(BYTES_PER_SEC * 2);
  // 一時ファイルは残らない
  await expect(readFile(join(summary.dir, `${SESSION_RECORD_FILE}.tmp`))).rejects.toThrow();
});

test('SessionManager.stop: 停止自体が失敗しても session.json を残してから失敗を投げる', async () => {
  const base = await makeBase();
  const session = await makeRecordedSession(base);
  session.stop = async () => { throw new Error('connection destroy failed'); };
  // ファイル一覧も取れない状況でも、メモリ上の発話区間は残す
  session.listTracks = async () => { throw new Error('stat failed'); };
  const mgr = new SessionManager({ client: new Client({ intents: [] }), baseDir: base });
  mgr.byGuild.set('111111111111111111', session);

  await expect(mgr.stop('111111111111111111')).rejects.toThrow('connection destroy failed');

  const record = await readSessionRecord(session.dir);
  assert(record);
  expect(record.tracks.find((t) => t.userId === 'u2')).toStrictEqual({
    userId: 'u2', displayName: 'Bob', utterances: [{ startedAt: T0 + 3000, endedAt: T0 + 4000, byteStart: 0, byteEnd: BYTES_PER_SEC }],
  });
});

test('SessionManager.stop: session.json を書けなくても停止は成功する', async () => {
  const base = await makeBase();
  const session = await makeRecordedSession(base);
  const mgr = new SessionManager({ client: new Client({ intents: [] }), baseDir: base });
  mgr.byGuild.set('111111111111111111', session);
  // 書き込み先をディレクトリにして rename を失敗させる
  await mkdir(join(session.dir, SESSION_RECORD_FILE));

  const { tracks } = await mgr.stop('111111111111111111');
  expect(tracks.length).toBe(2);
});

/** セッションディレクトリを作る。files は name -> 中身。 */
async function makeDir(base: string, id: string, files: Record<string, string | Buffer>) {
  const dir = join(base, id);
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  return dir;
}

test('findInterruptedSessions: PCM があって transcript.json が無いものだけを拾う', async () => {
  const base = await makeBase();
  await makeDir(base, 'a-interrupted-with-record', { 'u1.pcm': 'xx', [SESSION_RECORD_FILE]: '{}' });
  await makeDir(base, 'b-interrupted-no-record', { 'u1.pcm': 'xx' });
  await makeDir(base, 'c-upload-failed', { 'u1.pcm': 'xx', 'transcript.json': '{}' }); // reupload.ts の対象
  await makeDir(base, 'd-uploaded', { 'u1.wav': 'xx', 'transcript.json': '{}' }); // 完了(PCM 削除済み)
  await makeDir(base, 'e-empty', {});
  await makeDir(base, 'f-silent', { 'u1.pcm': '' }); // 0 バイトの PCM は録音なし
  await makeDir(base, 'g-recording', { 'u1.pcm': 'xx' });
  await writeFile(join(base, 'stray.pcm'), 'xx'); // ディレクトリ以外は見ない

  expect(await findInterruptedSessions(base, { exclude: ['g-recording'] })).toStrictEqual([
    { id: 'a-interrupted-with-record', hasRecord: true },
    { id: 'b-interrupted-no-record', hasRecord: false },
  ]);
});

test('findInterruptedSessions: 録音ルートが無ければ空(初回起動)', async () => {
  const base = await makeBase();
  expect(await findInterruptedSessions(join(base, 'missing'))).toStrictEqual([]);
});

test('loadInterruptedSession: session.json があれば発話区間つきで戻し、PCM の位置とサイズは実ファイルから取る', async () => {
  const base = await makeBase();
  const mgr = new SessionManager({ client: new Client({ intents: [] }), baseDir: base });
  mgr.byGuild.set('111111111111111111', await makeRecordedSession(base));
  const stopped = await mgr.stop('111111111111111111');

  // 録音時と別の場所(RECORDINGS_DIR)へ移しても復旧できる
  const moved = `${base}-moved`;
  await rename(base, moved);
  onTestFinished(() => rm(moved, { recursive: true, force: true }));
  // ミックス途中で落ちたときに残る一時ファイルは話者として扱わない
  await writeFile(join(moved, SESSION_ID, 'mixed.m4a.tmp.pcm'), Buffer.alloc(BYTES_PER_SEC));

  const { summary, tracks, hasRecord } = await loadInterruptedSession(moved, SESSION_ID);

  expect(hasRecord).toBe(true);
  expect(summary).toStrictEqual({ ...stopped.summary, dir: join(moved, SESSION_ID) });
  expect(tracks.map((t) => t.userId).sort()).toStrictEqual(['u1', 'u2']);
  const byUser = Object.fromEntries(tracks.map((t) => [t.userId, t]));
  expect(byUser.u1).toStrictEqual({
    userId: 'u1', displayName: 'Alice', pcmPath: join(moved, SESSION_ID, 'u1.pcm'), bytes: BYTES_PER_SEC * 2, durationSec: 2,
    utterances: stopped.tracks.find((t) => t.userId === 'u1')!.utterances,
  });
  expect(byUser.u2.displayName).toBe('Bob');
  expect(byUser.u2.utterances?.length).toBe(1);
});

test('loadInterruptedSession: session.json が無ければ ID とファイル時刻から組み立て、発話区間は空(時刻情報なしの文字起こし)', async () => {
  const base = await makeBase();
  await makeDir(base, SESSION_ID, { 'u1.pcm': Buffer.alloc(BYTES_PER_SEC * 3) });

  const { summary, tracks, hasRecord } = await loadInterruptedSession(base, SESSION_ID);

  expect(hasRecord).toBe(false);
  expect(summary.guildId).toBe('111111111111111111');
  expect(summary.channelId).toBe('222222222222222222');
  expect(summary.participants).toStrictEqual([]);
  expect(summary.endedAt).toBeTypeOf('number');
  expect(tracks).toStrictEqual([{
    userId: 'u1', displayName: 'u1', pcmPath: join(base, SESSION_ID, 'u1.pcm'), bytes: BYTES_PER_SEC * 3, durationSec: 3, utterances: [],
  }]);
});

test('loadInterruptedSession: 対象外・壊れた記録は文字起こし(課金)に進まず失敗する', async () => {
  const base = await makeBase();
  await makeDir(base, 'upload-failed', { 'u1.pcm': 'xx', 'transcript.json': '{}' });
  await expect(loadInterruptedSession(base, 'upload-failed')).rejects.toThrow(/reupload\.ts/);

  await makeDir(base, 'no-pcm', { 'u1.wav': 'xx' });
  await expect(loadInterruptedSession(base, 'no-pcm')).rejects.toThrow(/\.pcm がありません/);

  await makeDir(base, 'broken', { 'u1.pcm': 'xx', [SESSION_RECORD_FILE]: JSON.stringify({ version: 1, summary: { id: 'broken' }, tracks: [] }) });
  await expect(loadInterruptedSession(base, 'broken')).rejects.toThrow(/形式が不正/);

  const other = { version: 1, summary: { id: 'other', guildId: 'g', channelId: 'c', startedAt: 1, endedAt: 2, participants: [] }, tracks: [] };
  await makeDir(base, 'mismatch', { 'u1.pcm': 'xx', [SESSION_RECORD_FILE]: JSON.stringify(other) });
  await expect(loadInterruptedSession(base, 'mismatch')).rejects.toThrow(/一致しません/);

  // JSON.parse で Infinity になる数値は時刻・バイト位置として使えない
  const infinite = '{"version":1,"summary":{"id":"infinite","guildId":"g","channelId":"c","startedAt":1,"endedAt":2,"participants":[]},'
    + '"tracks":[{"userId":"u1","displayName":"A","utterances":[{"startedAt":1,"endedAt":2,"byteStart":0,"byteEnd":1e400}]}]}';
  await makeDir(base, 'infinite', { 'u1.pcm': 'xx', [SESSION_RECORD_FILE]: infinite });
  await expect(loadInterruptedSession(base, 'infinite')).rejects.toThrow(/形式が不正/);

  const badName = { ...other, summary: { ...other.summary, id: 'bad-name', channelName: 123 } };
  await makeDir(base, 'bad-name', { 'u1.pcm': 'xx', [SESSION_RECORD_FILE]: JSON.stringify(badName) });
  await expect(loadInterruptedSession(base, 'bad-name')).rejects.toThrow(/形式が不正/);
});
