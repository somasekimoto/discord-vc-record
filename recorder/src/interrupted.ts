/**
 * interrupted.ts — 文字起こしされないまま残った(中断された)録音セッションを見つけ、復旧用に組み立て直す。
 *
 * 判定: セッションディレクトリに空でない .pcm があり、transcript.json が無い。
 *   - pipeline は transcript.json を書いてからアップロードし、成功したら PCM を消す
 *     (pipeline.ts)。よって「PCM あり・transcript.json あり」はアップロードだけ失敗した
 *     セッション(reupload.ts の対象)で、中断ではない。
 *   - 文字起こし中のセッションも同じ形に見える。起動直後(pipeline が1本も走っていない時点)
 *     にだけ使うこと。
 *
 * 発話区間などの情報は session.json(session-record.ts)から戻す。無い場合
 * (この仕組みより前の録音、停止処理まで届かなかった OOM・SIGKILL)は
 * PCM だけから組み立て、pipeline は話者別の一括文字起こし(時刻情報なし)に落ちる。
 */
import type { SessionSnapshot, Track } from './types.ts';
import { errorCode, errorMessage } from './types.ts';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PCM_FORMAT } from './recorder.ts';
import { readSessionRecord, SESSION_RECORD_FILE } from './session-record.ts';

const BYTES_PER_SEC = PCM_FORMAT.sampleRate * PCM_FORMAT.channels * (PCM_FORMAT.bitsPerSample / 8);

export interface InterruptedSession {
  id: string;
  /** session.json があり、発話区間つきで復旧できるか */
  hasRecord: boolean;
}

/** ディレクトリ内の話者 PCM(`<userId>.pcm`、空でないもの)を userId と実サイズつきで返す。 */
async function listPcm(dir: string) {
  const pcms = [];
  for (const name of await readdir(dir)) {
    // mix.ts の一時ファイル(mixed.m4a.tmp.pcm)はミックス途中で落ちると残る。話者として数えない
    if (!name.endsWith('.pcm') || name.endsWith('.tmp.pcm')) continue;
    const full = join(dir, name);
    const st = await stat(full);
    if (st.size === 0) continue;
    pcms.push({ userId: name.slice(0, -'.pcm'.length), path: full, bytes: st.size, mtimeMs: st.mtimeMs });
  }
  return pcms;
}

async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
}

/**
 * 中断セッションの一覧を返す。読めないディレクトリは飛ばしてログに残す。
 *
 * @param baseDir 録音ルート(RECORDINGS_DIR)
 * @param [opts.exclude] 録音中など対象外にするセッションID
 */
export async function findInterruptedSessions(baseDir: string, { exclude = [] }: { exclude?: Iterable<string> } = {}) {
  const excluded = new Set(exclude);
  let entries;
  try {
    entries = await readdir(baseDir, { withFileTypes: true });
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') console.error(`[interrupted] failed to read ${baseDir}: ${errorMessage(err)}`);
    return [];
  }
  const found: InterruptedSession[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || excluded.has(entry.name)) continue;
    const dir = join(baseDir, entry.name);
    try {
      if (await exists(join(dir, 'transcript.json'))) continue;
      if ((await listPcm(dir)).length === 0) continue;
      found.push({ id: entry.name, hasRecord: await exists(join(dir, SESSION_RECORD_FILE)) });
    } catch (err) {
      console.error(`[interrupted] failed to inspect ${dir}: ${errorMessage(err)}`);
    }
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 中断セッションを pipeline.process() に渡せる形に組み立て直す。
 * PCM のパスとサイズは常に実ファイルから取る。
 */
export async function loadInterruptedSession(baseDir: string, sessionId: string): Promise<{ summary: SessionSnapshot; tracks: Track[]; hasRecord: boolean }> {
  const dir = join(baseDir, sessionId);
  if (await exists(join(dir, 'transcript.json'))) {
    throw new Error(`transcript.json があるため中断セッションではありません。アップロードのやり直しは reupload.ts を使ってください: ${dir}`);
  }
  const pcms = await listPcm(dir);
  if (pcms.length === 0) throw new Error(`空でない .pcm がありません: ${dir}`);

  const record = await readSessionRecord(dir);
  if (record && record.summary.id !== sessionId) {
    throw new Error(`${SESSION_RECORD_FILE} のセッションID(${record.summary.id})がディレクトリ名と一致しません: ${dir}`);
  }

  const tracks: Track[] = pcms.map((p) => {
    const saved = record?.tracks.find((t) => t.userId === p.userId);
    return {
      userId: p.userId,
      displayName: saved?.displayName ?? record?.summary.participants.find((x) => x.userId === p.userId)?.displayName ?? p.userId,
      pcmPath: p.path,
      bytes: p.bytes,
      durationSec: Math.round(p.bytes / BYTES_PER_SEC),
      utterances: saved?.utterances ?? [],
    };
  });

  if (record) return { summary: { ...record.summary, dir }, tracks, hasRecord: true };

  // session.json が無い: ID(`${guildId}-${channelId}-${hrtime}`、recorder.ts)とファイル時刻から近似する。
  // hrtime は実時刻ではないので、開始はディレクトリの作成時刻(start() で mkdir)、
  // 終了は PCM の最終更新で代用する。作成時刻を持たない FS では開始は不明(null)。
  const [guildId = '', channelId = ''] = sessionId.split('-');
  const { birthtimeMs } = await stat(dir);
  return {
    summary: {
      id: sessionId,
      guildId,
      channelId,
      channelName: null,
      startedAt: birthtimeMs > 0 ? birthtimeMs : null,
      endedAt: Math.max(...pcms.map((p) => p.mtimeMs)),
      dir,
      participants: [],
    },
    tracks,
    hasRecord: false,
  };
}
