/**
 * session-record.ts — 録音セッションの情報を session.json としてディスクへ残す。
 *
 * 発話区間(utterances)・参加者・開始/終了時刻は RecordingSession のメモリ上にしか無い。
 * 停止後の文字起こし(pipeline)が走らないまま再起動すると(SIGTERM/SIGINT による停止、
 * pipeline 途中の OOM 等)、PCM だけが残って時系列の議事録を作れなくなる。
 * 停止の確定時にここへ書いておき、recover.ts がこれを読んで pipeline をやり直す。
 *
 * PCM のパス・サイズは書かない。復旧時にディレクトリの実ファイルから取り直す
 * (録音時と復旧時で RECORDINGS_DIR の絶対パスが違ってもよいように)。
 */
import type { SessionSnapshot, Track, Utterance, Participant } from './types.ts';
import { errorCode } from './types.ts';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SESSION_RECORD_FILE = 'session.json';

export interface SessionRecordTrack {
  userId: string;
  displayName: string;
  utterances: Utterance[];
}
export interface SessionRecord {
  version: 1;
  summary: Omit<SessionSnapshot, 'dir'>;
  tracks: SessionRecordTrack[];
}

/**
 * summary.dir に session.json を書く。一時ファイル + rename で、途中で落ちても
 * 壊れた JSON が残らないようにする。
 */
export async function writeSessionRecord(summary: SessionSnapshot, tracks: Pick<Track, 'userId' | 'displayName' | 'utterances'>[]) {
  const { dir, ...rest } = summary;
  const record: SessionRecord = {
    version: 1,
    summary: rest,
    tracks: tracks.map((t) => ({ userId: t.userId, displayName: t.displayName, utterances: t.utterances ?? [] })),
  };
  const path = join(dir, SESSION_RECORD_FILE);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(record), 'utf8');
  await rename(tmp, path);
  return path;
}

/**
 * session.json を読む。無い場合は null。形式が合わない場合は Error を投げる
 * (復旧の根拠を誤ったまま文字起こしと課金を進めないため)。
 */
export async function readSessionRecord(dir: string): Promise<SessionRecord | null> {
  let raw;
  try {
    raw = await readFile(join(dir, SESSION_RECORD_FILE), 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isSessionRecord(parsed)) {
    throw new Error(`${SESSION_RECORD_FILE} の形式が不正です: ${join(dir, SESSION_RECORD_FILE)}`);
  }
  return parsed;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}
// 1e400 等は JSON.parse で Infinity になる。時刻・バイト位置としては使えないので弾く
const isFiniteNumber = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const isNullableNumber = (v: unknown) => v === null || isFiniteNumber(v);
const isOptionalNullableString = (v: unknown) => v === undefined || v === null || typeof v === 'string';

function isUtterance(v: unknown): v is Utterance {
  return isObject(v) && ['startedAt', 'endedAt', 'byteStart', 'byteEnd'].every((k) => isFiniteNumber(v[k]));
}
function isParticipant(v: unknown): v is Participant {
  return isObject(v) && typeof v.userId === 'string' && typeof v.displayName === 'string'
    && isFiniteNumber(v.joinedAt) && isNullableNumber(v.leftAt);
}

function isSessionRecord(v: unknown): v is SessionRecord {
  if (!isObject(v) || v.version !== 1 || !isObject(v.summary) || !Array.isArray(v.tracks)) return false;
  const s = v.summary;
  if (typeof s.id !== 'string' || typeof s.guildId !== 'string' || typeof s.channelId !== 'string') return false;
  if (!isOptionalNullableString(s.channelName) || !(s.startedByUserId === undefined || typeof s.startedByUserId === 'string')) return false;
  if (!isNullableNumber(s.startedAt) || !isNullableNumber(s.endedAt)) return false;
  if (!Array.isArray(s.participants) || !s.participants.every(isParticipant)) return false;
  return v.tracks.every((t) => isObject(t) && typeof t.userId === 'string' && typeof t.displayName === 'string'
    && Array.isArray(t.utterances) && t.utterances.every(isUtterance));
}
