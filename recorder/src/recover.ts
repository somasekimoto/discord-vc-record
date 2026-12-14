/**
 * recover.ts — 文字起こしされないまま残った(中断された)セッションを文字起こし・アップロードする
 *
 * 録音中・文字起こし中に recorder が再起動すると、PCM だけが残り transcript.json が作られない。
 * reupload.ts は transcript.json を前提にするので、そうしたセッションはこちらで復旧する。
 * 対象は起動時ログの「未処理の録音セッション」に出る ID。
 *
 * session.json(停止時に書かれる)があれば発話区間つきで、通常の停止と同じ時系列の議事録になる。
 * 無ければ話者別の一括文字起こし(時刻情報なし)になる。
 *
 * STT を呼ぶので料金がかかる。recorder が別のセッションを文字起こし中でないときに実行する
 * (同じ VM のメモリを取り合うため)。
 *
 * 使い方:
 *   node src/recover.ts <sessionId>
 *   (RECORDINGS_DIR 配下の <sessionId>/ を対象。既定 ./recordings)
 */
// ローカル実行で .env の OPENAI_API_KEY 等を読む。読めないと全区間が STT 失敗のまま
// transcript.json が書かれ、以後は処理済み扱いになって再実行できないため、他の import より先に置く。
import 'dotenv/config';
import { process as runPipeline } from './pipeline.ts';
import { loadInterruptedSession } from './interrupted.ts';

const sessionId = process.argv[2];
if (!sessionId) {
  console.error('usage: node src/recover.ts <sessionId>');
  process.exit(1);
}

const { summary, tracks, hasRecord } = await loadInterruptedSession(process.env.RECORDINGS_DIR || './recordings', sessionId);
if (!hasRecord) {
  console.warn('[recover] session.json が無いため、発話区間なし(話者別・時刻情報なし)で文字起こしします。開始・終了時刻はファイル時刻からの近似です。');
}
console.log(`[recover] session=${summary.id} tracks=${tracks.length} timeline=${hasRecord}`);
const { files, upload } = await runPipeline(summary, tracks);
console.log(`[recover] transcript: ${files.mdPath}`);
console.log(JSON.stringify(upload, null, 2));
process.exit(upload.uploaded ? 0 : 1);
