/**
 * index.ts — 録音Bot エントリポイント。
 *
 * Discord Gateway に接続し、スラッシュコマンド(/record, /setup)を処理する。
 * 録音は SessionManager(recorder.ts)へ委譲。
 * /record stop 後の文字起こし・保管は pipeline.ts(Phase 2)へ委譲する。
 */
import type { ChatInputCommandInteraction, SendableChannels } from 'discord.js';
import type { SessionSnapshot, Track } from './types.ts';
import type { StartOptions } from './ports.ts';
import { errorMessage } from './types.ts';
import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Client, GatewayIntentBits, MessageFlags } from 'discord.js';
import { SessionManager, NoActiveSessionError } from './recorder.ts';
import { process as runPipeline } from './pipeline.ts';
import {
  JoinPromptNotifier,
  parsePromptChannelIds,
  handleStartButton,
  START_BUTTON_PREFIX,
} from './join-prompt.ts';
import { AutoStopController, parseEmptyDelayMs } from './auto-stop.ts';
import { purgeOldSessions, parseRetentionMs, checkDiskSpace } from './cleanup.ts';
import { findInterruptedSessions } from './interrupted.ts';
import { BusyTracker, DEFAULT_BUSY_FILE } from './busy.ts';
import type { PipelineReservation } from './busy.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RECORDINGS_DIR = process.env.RECORDINGS_DIR ?? join(__dirname, '..', 'recordings');

const { DISCORD_TOKEN } = process.env;
if (!DISCORD_TOKEN) {
  console.error('[bot] DISCORD_TOKEN を .env に設定してください');
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

// デプロイ時に「録音中・文字起こし中なら再起動を待つ」ために読む(busy.ts、scripts/wait-recorder-idle.sh)。
// sessions より先に作り、録音の登録・解除のたびに書き出す。
const busy = new BusyTracker({ path: process.env.BUSY_FILE ?? DEFAULT_BUSY_FILE, countSessions: () => sessions.byGuild.size });
const sessions = new SessionManager({ client, baseDir: RECORDINGS_DIR, onChange: () => busy.write() });
busy.write();

// 指定 VC への入室時に /rec start を促す(未設定なら無効)
const promptChannelIds = parsePromptChannelIds(process.env.RECORD_PROMPT_CHANNEL_IDS);
const joinPrompt = promptChannelIds.length
  ? new JoinPromptNotifier({ channelIds: promptChannelIds, sessions })
  : null;
if (joinPrompt) {
  console.log(`[bot] join prompt enabled for channels: ${promptChannelIds.join(', ')}`);
}

// VC が無人になったら猶予付きで自動停止(AUTO_STOP_EMPTY_SEC=0 で無効)
const autoStopDelayMs = parseEmptyDelayMs(process.env.AUTO_STOP_EMPTY_SEC);
const autoStop = autoStopDelayMs > 0
  ? new AutoStopController({
      sessions,
      emptyDelayMs: autoStopDelayMs,
      fetchChannel: async (channelId) => {
        const channel = await client.channels.fetch(channelId!);
        if (!channel?.isSendable()) throw new TypeError('channel is not sendable');
        return channel;
      },
      getGuild: (guildId) => client.guilds.cache.get(guildId),
      stop: (guildId) => autoStopSession(guildId),
    })
  : null;
if (autoStop) {
  console.log(`[bot] auto-stop enabled: empty VC for ${autoStopDelayMs / 1000}s`);
}

// 保持期間を過ぎた録音データを削除(RECORDINGS_RETENTION_DAYS=0 で無効)。
// 正本は R2 側。ローカルは reupload.ts での復旧用の控えなので期限付きでよい。
const retentionMs = parseRetentionMs(process.env.RECORDINGS_RETENTION_DAYS);
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 長時間稼働で溜まるのを防ぐ定期実行
if (retentionMs > 0) {
  console.log(`[bot] retention enabled: purge recordings older than ${retentionMs / 86400_000}d`);
}

/** 録音中のセッションを巻き込まないよう除外して掃除する。 */
function purgeRecordings() {
  if (retentionMs <= 0) return Promise.resolve();
  const active = [...sessions.byGuild.values()].map((s) => s.id);
  return purgeOldSessions(RECORDINGS_DIR, { retentionMs, keep: active }).catch((err) => {
    console.error('[bot] purge error:', err);
  });
}

client.once('clientReady', () => {
  console.log(`[bot] logged in as ${client.user!.tag}`);
  // 掃除の後に数える(保持期間切れで消えるものは数えない)。起動直後で文字起こし中の
  // セッションは無いので、PCM だけ残ったものは前回の再起動で中断されたもの。
  purgeRecordings().then(reportInterruptedSessions).catch((err) => {
    console.error('[bot] interrupted session check error:', err);
  });
  // unref: 掃除待ちでプロセスの終了を妨げない
  setInterval(purgeRecordings, PURGE_INTERVAL_MS).unref();
});

/** 文字起こしされないまま残ったセッションを、運用者が気づけるようログに出す。 */
async function reportInterruptedSessions() {
  const active = [...sessions.byGuild.values()].map((s) => s.id);
  const found = await findInterruptedSessions(RECORDINGS_DIR, { exclude: active });
  if (found.length === 0) return;
  const retention = retentionMs > 0 ? `保持期間(${retentionMs / 86400_000}日)を過ぎると削除されます。` : '';
  console.warn(
    `[bot] 未処理の録音セッションが ${found.length} 件あります(文字起こし前に停止)。` +
      `node src/recover.ts <sessionId> で文字起こし・アップロードできます。${retention}`,
  );
  for (const s of found) {
    console.warn(`[bot]   ${s.id}${s.hasRecord ? '' : ' (session.json なし: 時刻情報なしで復旧)'}`);
  }
}

// VC への参加/退出を録音中セッションへ流す(participants の根拠)
client.on('voiceStateUpdate', (oldState, newState) => {
  sessions.routeVoiceState(oldState, newState);
  joinPrompt?.handleVoiceState(oldState, newState).catch((err) => {
    console.error('[bot] join prompt error:', err);
  });
  autoStop?.handleVoiceState(oldState, newState).catch((err) => {
    console.error('[bot] auto-stop error:', err);
  });
});

client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton() && interaction.customId.startsWith('autostop:')) {
    try {
      if (autoStop) {
        await autoStop.handleButton(interaction);
      } else {
        // 機能無効化後に残った古いボタン。無応答だと「インタラクション失敗」表示になる
        await interaction
          .reply({ content: '自動停止機能は現在無効です。', flags: MessageFlags.Ephemeral })
          .catch(() => {});
        await interaction.message?.edit({ components: [] }).catch(() => {});
      }
    } catch (err) {
      console.error('[bot] auto-stop button error:', err);
    }
    return;
  }
  if (interaction.isButton() && interaction.customId.startsWith(`${START_BUTTON_PREFIX}:`)) {
    try {
      await handleStartButton(interaction, {
        sessions,
        startSession,
        checkDisk: () => checkDiskSpace(RECORDINGS_DIR),
      });
    } catch (err) {
      console.error('[bot] start button error:', err);
    }
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  try {
    if (interaction.commandName === 'rec') {
      await handleRecord(interaction);
    } else if (interaction.commandName === 'setup') {
      await handleSetup(interaction);
    }
  } catch (err) {
    console.error('[bot] interaction error:', err);
    const msg = `エラー: ${errorMessage(err) ?? err}`;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(msg).catch(() => {});
    } else {
      await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }
});

async function handleRecord(interaction: ChatInputCommandInteraction) {
  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId!;

  if (sub === 'start') {
    // コマンドを打った人が今いる VC を録音対象にする
    const member = interaction.member;
    const voiceChannelId = member && 'voice' in member ? member.voice.channelId : undefined;
    if (!voiceChannelId) {
      await interaction.reply({
        content: '先にVCに参加してから /rec start を実行してください。',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply();
    const session = await startSession({
      guildId,
      channelId: voiceChannelId,
      startedByUserId: interaction.user.id,
      notifyChannelId: interaction.channelId, // 自動停止の通知先(このコマンドを打ったチャンネル)
    });

    const { warning } = await checkDiskSpace(RECORDINGS_DIR);
    await interaction.editReply(
      `🔴 録音を開始しました（セッション: \`${session.id}\`）\n` +
        `このVCの会話を話者ごとに記録します。終了するには \`/rec stop\` を実行してください。` +
        (warning ? `\n\n${warning}` : ''),
    );
    return;
  }

  if (sub === 'status') {
    const session = sessions.get(guildId);
    if (!session) {
      await interaction.reply({ content: '現在このサーバーで録音は行われていません。', flags: MessageFlags.Ephemeral });
    } else {
      // start() 完了前(VC 接続中)は startedAt が未確定。0 起点の巨大な経過時間を出さない。
      const elapsed = session.startedAt == null ? '開始処理中' : `${((Date.now() - session.startedAt) / 60000).toFixed(1)}分経過`;
      await interaction.reply({
        content: `🔴 録音中（${elapsed}、参加者 ${session.participants.size}名）`,
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (sub === 'stop') {
    await interaction.deferReply();
    const stopped = await stopSessionSafe(guildId);
    // 出ているボタン付きメッセージを片付ける(競合負けで stopped が null の場合も)
    await autoStop?.notifySessionEnded(guildId);
    if (!stopped) {
      // 自動停止と /rec stop が競合した場合もここに来る
      await interaction.editReply('現在このサーバーで録音は行われていません。');
      return;
    }
    const { summary, tracks, pipeline } = stopped;
    try {
      await interaction.editReply(formatStopReport(tracks));
    } finally {
      // 返信に失敗しても文字起こしは進める(録音を失わない)。
      if (pipeline) announcePipelineResult(summary, tracks, interaction.channel?.isSendable() ? interaction.channel : null, pipeline);
    }
    return;
  }
}

/**
 * 録音開始を行う。/rec start とボタンの両経路から呼ぶ共通処理。
 * 既に録音中の場合は SessionManager.start が throw する(二重開始の排他)。
 */
async function startSession({ guildId, channelId, startedByUserId, notifyChannelId }: StartOptions) {
  const guild = client.guilds.cache.get(guildId);
  const resolveName = (id: string) => guild?.members?.cache.get(id)?.displayName ?? id;
  return await sessions.start({
    guildId,
    channelId,
    startedByUserId,
    notifyChannelId,
    resolveName,
  });
}

/**
 * 録音停止を行う。進行中の録音がなければ null(停止経路の競合で後着になった場合を含む)。
 * session.stop 自体の失敗はそのまま投げ、呼び出し元でユーザーへ表面化させる。
 * 失敗時も PCM と session.json はディスクに残り、recover.ts で文字起こしからやり直せる。
 */
async function stopSessionSafe(guildId: string) {
  if (!sessions.get(guildId)) return null;
  // 停止処理(書き込みの確定)と、その後の文字起こしの開始までを busy に数える。
  // stop() は冒頭で録音の登録を外すため、ここで先に予約しないと停止中に idle に見える。
  const pipeline = busy.reserve();
  try {
    const stopped = await sessions.stop(guildId);
    if (stopped.tracks.length === 0) {
      pipeline.release();
      return { ...stopped, pipeline: null };
    }
    return { ...stopped, pipeline };
  } catch (err) {
    pipeline.release();
    // byGuild からの除去は stop() 冒頭で同期的に行われるため、このエラーは
    // 競合の後着を意味する。それ以外は本物の停止失敗として区別する。
    if (err instanceof NoActiveSessionError) return null;
    throw err;
  }
}

/** 無人検知による自動停止(AutoStopController から呼ばれる)。通知は /rec start のチャンネルへ。 */
async function autoStopSession(guildId: string) {
  const notifyChannelId = sessions.get(guildId)?.notifyChannelId;
  const fetchNotifyChannel = async () => {
    const channel = notifyChannelId ? await client.channels.fetch(notifyChannelId).catch(() => null) : null;
    return channel?.isSendable() ? channel : null;
  };

  let stopped;
  try {
    stopped = await stopSessionSafe(guildId);
  } catch (err) {
    // interaction が無い経路なので、通知チャンネルへ失敗を表面化させる
    console.error(`[bot] auto-stop failed (guild=${guildId}):`, err);
    const channel = await fetchNotifyChannel();
    await channel?.send(`⚠ 録音の自動停止に失敗しました: ${errorMessage(err)}`).catch(() => {});
    return;
  }
  if (!stopped) return;
  console.log(`[bot] auto-stopped session for guild ${guildId}`);
  const { summary, tracks, pipeline } = stopped;
  const channel = await fetchNotifyChannel();
  await channel?.send(formatStopReport(tracks)).catch(() => {});
  if (pipeline) announcePipelineResult(summary, tracks, channel, pipeline);
}

function formatStopReport(tracks: Track[]) {
  if (tracks.length === 0) return '⏹ 録音を終了しました。ただし音声が記録されませんでした。';
  const trackLines = tracks.map((t) => `・${t.displayName}: ${t.durationSec}秒`).join('\n');
  return (
    `⏹ 録音を終了しました（${tracks.length}トラック）\n${trackLines}\n\n` +
    `📝 文字起こし中です… 完了したらこのチャンネルに投稿します。`
  );
}

/**
 * 録音終了後にまとめて: wav 化 → STT → 議事録生成 → 保存。
 * 時間がかかるので非同期で進め、完了後にチャンネルへ投稿する。
 */
function announcePipelineResult(summary: SessionSnapshot, tracks: Track[], channel: SendableChannels | null, pipeline: PipelineReservation) {
  pipeline
    .run(() => runPipeline(summary, tracks))
    .then(async ({ minutes, files, upload }) => {
      const speakerCount = minutes.speakers.length;
      const link = upload?.uploaded
        ? `🔗 ${upload.viewUrl}\n（閲覧には対象ロールでのDiscordログインが必要です）`
        : `（WebUIアップロード未実行: ${upload?.reason ?? '設定なし'}。ローカル保存: \`${files.mdPath}\`）`;
      await channel
        ?.send(
          `✅ 文字起こしが完了しました（話者 ${speakerCount}名）\n` +
            `セッション \`${summary.id}\`\n${link}`,
        )
        .catch(() => {});
      console.log('[bot] transcript ready:', files.mdPath, '| uploaded:', upload?.uploaded);
    })
    .catch(async (err) => {
      console.error('[bot] pipeline error:', err);
      await channel?.send(`⚠ 文字起こしに失敗しました: ${errorMessage(err)}`).catch(() => {});
    });
}

async function handleSetup(interaction: ChatInputCommandInteraction) {
  const role = interaction.options.getRole('role', true);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const base = process.env.WEB_BASE_URL;
  const secret = process.env.INGEST_SECRET;
  if (!base || !secret) {
    await interaction.editReply('⚠ WEB_BASE_URL/INGEST_SECRET が未設定のため保存できません。');
    return;
  }
  const res = await fetch(`${base}/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
    body: JSON.stringify({ guildId: interaction.guildId, requiredRoleId: role.id }),
  });
  if (!res.ok) {
    await interaction.editReply(`⚠ ロール設定の保存に失敗しました: ${res.status}`);
    return;
  }
  await interaction.editReply(
    `✅ 閲覧許可ロールを **${role.name}** に設定しました。\n` +
      `このロールを持つメンバーがWebUIで文字起こしを閲覧できます。`,
  );
  console.log(`[bot] setup: guild=${interaction.guildId} requiredRole=${role.id} (${role.name})`);
}

// グレースフルシャットダウン: 録音中なら停止して書き込みを確定する。
// 文字起こしは kill 猶予(Fly の既定 5 秒)に収まらないのでここでは走らせない。
// sessions.stop() が書く session.json をもとに、再起動後に recover.ts で文字起こしする
// (起動時ログに未処理セッションとして出る)。
async function shutdown() {
  console.log('\n[bot] shutting down...');
  for (const guildId of [...sessions.byGuild.keys()]) {
    try {
      const { summary } = await sessions.stop(guildId);
      console.log(`[bot] stopped session ${summary.id} for guild ${guildId} (未文字起こし: 再起動後に recover.ts で復旧)`);
    } catch (err) {
      console.error(`[bot] error stopping ${guildId}:`, errorMessage(err));
    }
  }
  await client.destroy();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

client.login(DISCORD_TOKEN);
