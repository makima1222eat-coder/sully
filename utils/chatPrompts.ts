import { CHAT_BUBBLE_FORMAT_RULES } from './chatOutputStylePrompt';
import { resolveCharacterUser } from './userPersona';
import { isMonthlyRecallEnabled } from './monthlyRecall';
import { stripDateVoiceTranslations } from './dateVoiceText';
import {weatherForCharacter} from './characterWeather';
import {secretNoteContext} from './secretNote';
import { expandHomeContextHistory } from './homeContextSegments';
import { hasReliableMessageTimestamp, protectPendingChatTurn } from './storyTheaterTimeline';
import { sarPublicContext } from './vrWorld/kanataPublicContext';
import { kanataTitleContext } from './vrWorld/kanataTitle';
import { selectCharacterContextMessages } from './chatContextRange';

import { CharacterProfile, UserProfile, Message, Emoji, EmojiCategory, GroupProfile, RealtimeConfig, DailySchedule } from '../types';
import { ContextBuilder, canCharSeeUserListening } from './context';
import { BUILTIN_SULLY_ID, SULLY_CHAT_HANDOFF } from './sullyIdentity';
import { DB } from './db';
import { formatLifeSimResetCardForContext } from './lifeSimChatCard';
import { formatQixiEventCardForContext, tryParseQixiEventChatCard } from './qixiChatCard';
import { normalizeMessageContent, stickerNameFromUrl, theaterWhenPhrase } from './messageFormat';
import { formatTransferRecord } from './transferFormat';
import { computeCurrentListening, getCurrentSlot } from './charMusicSchedule';
import { getCharLyricSnippet } from './charLyricCache';
import { MusicCfg, loadMusicCfgStandalone, loadMusicPlaybackSnapshot, canAddSongToCharPlaylist } from '../context/MusicContext';
import { packageHas } from './iosPackage';
import { RealtimeContextManager, NotionManager, FeishuManager, defaultRealtimeConfig } from './realtimeContext';
import { getBackgroundUserLocationContext, getUserLocationContext } from './userLocation';
import { isScheduleFeatureOn } from './scheduleFeature';
import { VOICE_ACTING_GUIDE } from './minimaxTts';
import { FISH_VOICE_ACTING_GUIDE } from './fishAudioTts';
import { getElevenLabsModel, getTtsProvider, getVoicePromptOverride } from './ttsProvider';
import { getElevenLabsVoiceActingGuide } from './elevenLabsTts';
import { resolveCharTimeZone, nowInTimeZone, tzAwarenessNote } from './timezone';
import { buildLifeRecordInjection } from './lifeRecords';
import { isWorkerReachableUrl } from './amsgToolPack';
import { isAmsg2EnabledForChar } from './amsg2Tasks';
import { getCharNameById } from './charNameRegistry';
import { getLocalDateKey } from './localDate';
import { groupTopicSummaryText } from './groupChat/topicBoxes';
import { getDailyScheduleForChar } from './dailySchedule';
import { formatRelativeAge } from './groupChat/relativeTime';
import { isBlobRef } from './blobRef';
import { voiceLanguagePromptLabel } from './voiceLanguage';
import { normalizeVoiceTags } from './sanitize';

// 语音格式指导按当前 TTS 服务商二选一：用 MiniMax 才注入 MiniMax 那套（含 <#秒#> 停顿标记），
// 用鱼声则注入鱼声版（去掉 MiniMax 专属标记，改用标点 / 省略号控制停顿）。
// 用户在「设置 → 语音与写歌 → 语音提示词」里自定义过该服务商的指南时，优先用用户那份；留空则回退内置默认。
const voiceActingGuide = (): string => {
  const provider = getTtsProvider();
  const custom = getVoicePromptOverride(provider);
  if (custom) return custom;
  if (provider === 'fishaudio') return FISH_VOICE_ACTING_GUIDE;
  if (provider === 'elevenlabs') return getElevenLabsVoiceActingGuide(getElevenLabsModel());
  return VOICE_ACTING_GUIDE;
};

/**
 * 这个值是「一张图 / 一段媒体」而不是正文吗？认三种形态：内嵌 data URL、http(s) 外链、
 * blobref 令牌（二进制在 IndexedDB，字段里只留 `blobref:<id>` 短令牌，见 utils/blobRef.ts）。
 *
 * 令牌尤其要认：它只有 ~28 字，任何按长度截断的兜底都拦不住它整条溜进 prompt；而发请求时
 * 网络出口那层（utils/apiBlobRefs.ts）会把请求体里的令牌统一还原成完整 data URL——
 * 于是一个短短的令牌到了对面就是几 MB 的 base64，而且每轮对话重发一次。
 */
const isMediaValue = (value: unknown): boolean => {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return /^(data:|https?:\/\/)/i.test(trimmed) || isBlobRef(trimmed);
};

// 群活动注入专用：把一条群消息压成"适合塞进别人私聊背景"的短文本。
// 关键：image 消息的 content 是 blobref 令牌或 base64（群里发图走 processImage 压成 JPEG，
// 单张几十 KB），卡片是大段 JSON，emoji 是令牌或图床 URL——这些原样内联进每位成员的私聊 system prompt
// 都是纯噪声，base64 图片更会把上下文直接撑爆（几张群图就能顶到 8w+ 字符，
// 解散群后该角色私聊上下文从 ~10w 掉回 ~3w 即由此而来）。
// 注意：私聊自己的历史不会有这个问题，buildMessageHistory 把图片走 image_url 结构化字段、
// 文本里只留 [User sent an image] 标记；这里只是把同样的"不要把媒体当文本塞"对齐到群注入。
// 处理方式：只内联纯文本（超长截断），其余一律占位符。
const GROUP_MSG_TEXT_CAP = 500;
function summarizeGroupMsgContent(m: Message): string {
    const meta = (m.metadata as any) || {};
    switch (m.type) {
        case 'image': return '[图片]';
        case 'emoji': return '[表情]';
        case 'interaction': return '[戳了戳]';
        // 转账保持轻占位符, 不迁 [[记录:TRANSFER]] —— 这里是别人对话的背景叙述, 整片都是
        // [图片]/[表情] 式短占位, 混重型 tag 破坏局部一致; 对它的模仿 transferFormat 的
        // BARE_TRANSFER_RE 兜得住。
        case 'transfer': return `[转账${meta.amount ?? ''}]`;
        case 'social_card': return `[分享帖子${meta.post?.title ? '：' + meta.post.title : ''}]`;
        case 'friend_feed_share_card': return '[分享好友圈帖子]';
        case 'chat_forward': return '[转发的聊天记录]';
        case 'xhs_card': return '[小红书笔记]';
        case 'score_card': return '[评分卡]';
        case 'music_card': return '[分享音乐]';
        case 'mcd_card': return '[麦当劳点餐]';
        case 'html_card': return '[HTML卡片]';
        case 'news_card': return '[新闻卡片]';
        case 'trpg_card': return `[TRPG游戏片段${meta.trpg?.gameTitle ? '：《' + meta.trpg.gameTitle + '》' : ''}]`;
        case 'novel_card': return `[笔友会小说章节${meta.novel?.bookTitle ? '：《' + meta.novel.bookTitle + '》' : ''}]`;
        case 'world_card': return `[家园生活记录${meta.worldName ? '：' + meta.worldName : ''}]`;
        case 'sim_card': return `[一段回忆${meta.simCard?.theme ? '：' + meta.simCard.theme : ''}]`;
        case 'phone_card': return `[手机内容${meta.phoneCard?.title ? '：' + meta.phoneCard.title : ''}]`;
        case 'group_topic_card': return `[群聊公共话题盒${meta.groupTopicBox?.title ? '：' + meta.groupTopicBox.title : ''}] ${meta.groupTopicBox?.summary ? groupTopicSummaryText(meta.groupTopicBox) : m.content || ''}`;
        default: {
            const c = typeof m.content === 'string' ? m.content : '';
            // 兜底：任何 data:/http(s) 链接、blobref 令牌都不内联，防止异常/未来新增类型漏网
            // （令牌内联出去还会在网络出口被还原成完整 data URL，比原样漏一个 URL 贵得多）
            if (isMediaValue(c)) return '[媒体]';
            return c.length > GROUP_MSG_TEXT_CAP ? c.slice(0, GROUP_MSG_TEXT_CAP) + '…' : c;
        }
    }
}

export type ChatModeTransition = 'call' | 'video' | 'date' | 'story';

const getChatModeTransition = (message: Message): ChatModeTransition | null => {
    const source = message.metadata?.source;
    if (source === 'date') return 'date';
    if (source === 'story_theater' || source === 'story_theater_memory') return 'story';
    if (source === 'call' || source === 'call-end-popup') {
        return message.metadata?.callMode === 'video' ? 'video' : 'call';
    }
    return null;
};

/**
 * 判断当前是不是「从特殊互动模式回到 ChatApp 后，尚未产生普通聊天回复」的第一轮。
 *
 * 用户可能连续发送多个气泡再点生成，所以普通 user 消息不会截断搜索；一旦已经出现
 * 普通 assistant 回复，就说明格式切换已经完成，不应在后续每一轮重复提醒。
 * 普通 system 日志也不参与判断，避免挂断卡片与其他后台提示把真正的来源隔开。
 */
export const detectChatModeTransition = (messages: readonly Message[]): ChatModeTransition | null => {
    let hasPendingChatInput = false;

    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        const mode = getChatModeTransition(message);
        if (mode) return hasPendingChatInput ? mode : null;

        // 刚送达的定时主动消息不是对待回复输入的回答，也不代表线上格式已经切换。
        if (message.role === 'assistant' && message.metadata?.activeMsg2?.taskId != null) continue;
        if (message.role === 'assistant') return null;
        if (message.role === 'user') hasPendingChatInput = true;
    }

    return null;
};

/**
 * buildSystemPrompt / buildSystemPromptParts 的构建选项。
 *
 * `forFirePack` = 这份 prompt 是给主动消息打包的：模板在最后一次聊天时打好，到点才渲染。
 * 「打包这一刻」的状态到触发时早就过期了，所以下面这些块一律不烤进去——
 *
 * | 块 | 不烤的原因 | 到点谁来补 |
 * |---|---|---|
 * | 「现在是 X」时间块 | 打包时刻的钟，到点已过期 | worker 填 AMSG_SLOT_CURRENT_TIME |
 * | 【真实世界感知系统】（今日节日 / 天气 / 热搜） | 全是打包那天那一刻的，跨天说错节日、大晴天叫人带伞、同一批旧闻反复当「最近真实发生」 | worker 填 AMSG_SLOT_REALTIME_WORLD（到点自己去拉一次） |
 * | 日程当前时段 + 此刻在听的歌 | 3am 触发会说「我在健身房呢」 | worker 填 AMSG_SLOT_SCENE（随包带整天作息表现算） |
 * | 「你刚刚和对方结束了一通电话 / 见面」 | 打包时刚挂电话，到点可能是第二天凌晨 | 不补 |
 * | 「用户此刻也在《彼方》里」 | 说的是用户当下挂在哪个房间，人下线几小时后角色还在说「看你小人挂在听歌房」 | 不补（worker 够不着用户此刻的彼方状态） |
 * | 群聊背景的「约 X 分钟前」 | 打包时的「刚才」到点变成昨天 | 保留绝对时间戳 |
 * | 生活记录的代记工具说明 | 后台没有用户新说的话，记下来的一定是重复或臆造 | 不补（摘要数据仍保留） |
 * | `[schedule_message]` 教学 | 排的是浏览器里的本地定时消息，App 关着没人派发 | worker 追加自己的排程工具说明 |
 * | 协同功能里「系统另给已有文件标题」那句 | 文件柜清单只在私聊请求里拼，模板里没有，留着这句角色会编文件或说没有 | 不补 |
 * | 彼方称号 | 游戏内装饰信息，主动开口用不上，带上反而容易拿它开场 | 不补 |
 *
 * 记忆宫殿召回与门牌不在这张表里：它们照常进模板，由 buildFirePack 打包时现跑一次召回
 * （即时对话复用本轮刚算的），只去掉按召回时刻算的「今天 / 距今约 N 天」。
 *
 * buildFirePack 不走 buildChatRequestPayload，后者每轮另拼的这些块也不进模板：
 * 智能语境由 buildFirePack 调用共用渲染器补入，明确标注为最近对话分析；
 * 下列现场块仍不进模板：
 * 小程序 / 瑞一杯快照与串门申请（都是用户此刻开着的界面状态）、
 * SAR 模块说明与输出容器（worker 只在即时对话里拆 SAR 信封，定时触发会把容器原样发给用户）。
 */
export interface PromptBuildOptions {
    /** Other conversation surfaces replace only app rules; shared context and recency stay identical. */
    appRules?: string;
    /** 易变段报时后带「对方那边几点」。只给隔着手机的线上聊天，由调用方按场合打开。 */
    includeUserClock?: boolean;
    /** 已完成清洗的实际消息，由公共上下文管线统一处理世界书。 */
    history?: import('./context').ContextMessage[];
    /**
     * 世界书生效场景。除 forFirePack 外每个调用方都必须传（contextPipeline.test.ts 静态检查）；
     * 主动消息模板不传，它在打包时自己按主动消息场景预筛世界书。
     */
    scene?: import('./worldbookScenes').WorldbookSceneId;
    forFirePack?: boolean;
    /** Device-only foreground lookup; cloud templates never carry a location snapshot. */
    includeUserLocation?: boolean;
    /** 主 API 从完整数据库历史识别出的「刚从哪种模式回到 ChatApp」。 */
    returningFromMode?: ChatModeTransition;
    /**
     * `timelyByWorker` = 这份 prompt 会交给 amsg worker 在 fire 时刻补时效段
     * （即时对话路径）。与 forFirePack 的区别：只裁「worker 那边有对应槽位」的
     * 时效块——当前时间块、【真实世界感知系统】（节日/天气/热搜）；本地私有的
     * 易变段（召回/buff/音乐/日程/群聊/彼方）照常保留，它们在发送时刻是新鲜的，
     * 而 worker 拿不到。不裁的话，模型会在一份 prompt 里看到两个钟、两份互不
     * 重叠的热搜（前端快照版 + worker 现拉版），且两段都自称「来自真实世界」。
     * `[schedule_message]` 教学是否保留还要看角色的 2.0 开关，见下方
     * scheduleMessageTagEnabled 处的说明。
     */
    timelyByWorker?: boolean;
}

export const ChatPrompts = {
    // 格式化时间戳（tz 非空时按该时区折算墙上时间，用于自定义时区角色）
    formatDate: (ts: number, tz?: string) => {
        const d = nowInTimeZone(tz, new Date(ts));
        return `${d.getFullYear()}-${(d.getMonth()+1).toString().padStart(2,'0')}-${d.getDate().toString().padStart(2,'0')} ${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}`;
    },

    // 格式化时间差提示（tz 影响「深夜/清晨」判断，时差本身不变）
    getTimeGapHint: (lastMsg: Message | undefined, currentTimestamp: number, tz?: string): string => {
        if (!lastMsg) return '';
        const diffMs = currentTimestamp - lastMsg.timestamp;
        const diffMins = Math.floor(diffMs / (1000 * 60));
        const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
        const currentHour = nowInTimeZone(tz, new Date(currentTimestamp)).getHours();
        const isNight = currentHour >= 23 || currentHour <= 6;
        if (diffMins < 10) return '';
        if (diffMins < 60) return `[System: ${diffMins} minutes since the last message. A brief pause.]`;
        if (diffHours < 6) {
            if (isNight) return `[System: ${diffHours} hours since the last message. It is late night / early morning. Silence is normal — they were probably sleeping.]`;
            return `[System: ${diffHours} hours since the last message. The user stepped away for a while.]`;
        }
        if (diffHours < 24) return `[System: ${diffHours} hours since the last message. A long gap.]`;
        const days = Math.floor(diffHours / 24);
        return `[System: ${days} days since the last message. The user has been gone a long time. React according to your relationship — missing them, being upset, worried, or indifferent.]`;
    },

    // 按角色可见性过滤表情包分类与表情。
    // 规则与 Chat.tsx 的 visibleCategories / aiVisibleEmojis 保持一致：
    // 分类未设 allowedCharacterIds（或为空）= 所有角色可见；否则只有名单内角色可见。
    // 表情若属于一个对该角色不可见的分类，则一并隐藏（无 categoryId 的旧表情归入默认组）。
    // 主动消息（proactive）等不经过 Chat.tsx UI 的路径必须复用本函数，
    // 否则角色会在主动消息里用到不属于自己范围的表情包。
    filterVisibleEmojis: (
        emojis: Emoji[],
        categories: EmojiCategory[],
        charId: string,
    ): { emojis: Emoji[]; categories: EmojiCategory[] } => {
        const visibleCategories = categories.filter(cat => {
            if (cat.personalOnly) return false;
            if (!cat.allowedCharacterIds || cat.allowedCharacterIds.length === 0) return true;
            return cat.allowedCharacterIds.includes(charId);
        });
        const hiddenIds = new Set(
            categories.filter(c => !visibleCategories.some(vc => vc.id === c.id)).map(c => c.id),
        );
        const visibleEmojis = hiddenIds.size === 0
            ? emojis
            : emojis.filter(e => !hiddenIds.has(e.categoryId || 'default'));
        return { emojis: visibleEmojis, categories: visibleCategories };
    },

    // 构建表情包上下文
    buildEmojiContext: (emojis: Emoji[], categories: EmojiCategory[]) => {
        if (emojis.length === 0) return 'None';

        const grouped: Record<string, string[]> = {};
        const catMap: Record<string, string> = { 'default': 'General' };
        categories.forEach(c => catMap[c.id] = c.name);

        emojis.forEach(e => {
            const cid = e.categoryId || 'default';
            if (!grouped[cid]) grouped[cid] = [];
            grouped[cid].push(e.name);
        });

        return Object.entries(grouped).map(([cid, names]) => {
            const cName = catMap[cid] || 'Other';
            return `${cName}: [${names.join(', ')}]`;
        }).join('; ');
    },

    // 构建 System Prompt（拼接版，给主动消息等单串消费方；聊天主路径用 buildSystemPromptParts）
    buildSystemPrompt: async (
        char: CharacterProfile,
        userProfile: UserProfile,
        groups: GroupProfile[],
        emojis: Emoji[],
        categories: EmojiCategory[],
        currentMsgs: Message[],
        realtimeConfig?: RealtimeConfig,
        evolvedNarrative?: string,
        userListeningContext?: {
            songName: string;
            artists: string;
            lyricWindow: string[];
            activeIdx: number;
        } | null,
        isListeningTogether?: boolean,
        musicCfg?: MusicCfg,
        promptOptions?: PromptBuildOptions,
    ): Promise<string> => {
        const parts = await ChatPrompts.buildSystemPromptParts(
            char, userProfile, groups, emojis, categories, currentMsgs,
            realtimeConfig, evolvedNarrative, userListeningContext, isListeningTogether, musicCfg,
            // 本接口只返回文本，不能把深度条目移交给会被丢弃的 history 返回值。
            undefined, { ...promptOptions, history: undefined },
        );
        return parts.stable + parts.volatileState + parts.recencyTail;
    },

    /**
     * 构建 System Prompt —— 三段式。
     *
     * - stable：人设/世界书/印象/记忆库/行为规范/语音等「几轮甚至几天不变」的内容。
     *   作为消息数组第一条 system。前缀稳定 → 支持前缀缓存的中转能命中 prompt cache，
     *   几万 token 的 prefill 不用每轮重算（TTFT 直降）。
     * - volatileState：当前时间（分钟级）/宫殿召回/情绪 buff/实时天气/日程/音乐/群聊背景等
     *   「每轮都变」的状态。调用方放到**历史消息之后**的 system 消息里 —— 既不打断缓存前缀，
     *   又吃到 recency 注意力（时间/情绪本来就该离生成点近）。
     * - recencyTail：总纲「关于对方的表达」+「回到你自己」钢印。必须是模型开口前读到的
     *   最后内容 —— 调用方要保证任何模式块（双语/HTML/思考链/点单等）都拼在它**前面**。
     */
    buildSystemPromptParts: async (
        char: CharacterProfile,
        userProfile: UserProfile,
        groups: GroupProfile[],
        emojis: Emoji[],
        categories: EmojiCategory[],
        currentMsgs: Message[],
        realtimeConfig?: RealtimeConfig,  // 实时配置
        evolvedNarrative?: string,        // 进化后的意识流独白
        userListeningContext?: {
            songName: string;
            artists: string;
            lyricWindow: string[];
            activeIdx: number;
        } | null,
        // char 是否和 user 处于"一起听"状态（来自 MusicContext.listeningTogetherWith）。
        // 影响氛围措辞和互动工具提示；暂停/切歌/user 踢出都会让这个值变 false。
        isListeningTogether?: boolean,
        // MusicContext 的 cfg —— 用来给 char 自己的"此刻在听"拉稳定的歌词片段。
        // 不传也能用，只是 char 的 block 2 只有歌名 + 艺人，没有歌词。
        musicCfg?: MusicCfg,
        // 刚才一起听途中歌被切了（char 还没重新加入）—— 注入"察觉换歌"提示。
        recentTrackSwitch?: { songName: string; artists: string } | null,
        promptOptions?: PromptBuildOptions,
    ): Promise<{ stable: string; volatileState: string; recencyTail: string; history: import('./context').ContextMessage[] }> => {
        // 主动消息的模板是最后一次聊天时打好、到点才渲染的，凡是「打包这一刻」的状态
        // 到触发时都已经过期，一律不烤进模板。见 PromptBuildOptions 的清单。
        userProfile = resolveCharacterUser(userProfile, char);
        const forFirePack = promptOptions?.forFirePack === true;
        const monthlyRecallEnabled = isMonthlyRecallEnabled(char);
        const recallReference = monthlyRecallEnabled ? ' and `[[RECALL]]`' : '';
        // 即时对话：这一轮交给 worker 生成，时钟和真实世界块由它在 fire 时刻补。
        // 本地私有的易变段照常烤进去（worker 拿不到，而这一刻它们是新鲜的）。
        const timelyByWorker = promptOptions?.timelyByWorker === true;
        // 时间感知总闸：显式关闭时，任何由系统时钟派生的上下文都不能进入模型请求。
        // 用户自己在正文里提到的日期/时间仍属于对话事实，照常保留。
        const timeAware = char.timeAwarenessEnabled !== false;
        // ── 分段计时（定位瓶颈用）──
        const perfT0 = performance.now();
        const timings: Record<string, number> = {};
        const timed = async <T>(label: string, p: Promise<T>): Promise<T> => {
            const t0 = performance.now();
            try { return await p; }
            finally { timings[label] = Math.round(performance.now() - t0); }
        };

        // 2. 日程（被"日程注入"和"音乐氛围"两处共用，合并成一次查询）
        //    总开关关闭时跳过查询与注入，确保不额外调用任何 LLM 依赖链
        const scheduleFeatureOn = !forFirePack && isScheduleFeatureOn(char);
        const schedulePromise: Promise<DailySchedule | null> = scheduleFeatureOn
            ? getDailyScheduleForChar(char).catch(e => {
                console.error('Failed to load daily schedule:', e);
                return null;
            })
            : Promise.resolve(null);
        const userLocationPromise = forFirePack
            ? Promise.resolve(getBackgroundUserLocationContext(userProfile.name, char.id))
            : promptOptions?.includeUserLocation ? getUserLocationContext(userProfile.name, char.id, true) : Promise.resolve('');

        // 记忆宫殿检索结果现在从 char.memoryPalaceInjection 读取。
        // deferVolatile：时间/宫殿召回/情绪 buff 三块不进 stable，由下面的 volatileState 承接。
        const coreT0 = performance.now();
        const config = weatherForCharacter(realtimeConfig || defaultRealtimeConfig, char.id);
        if (!forFirePack && !timelyByWorker && char.timeAwarenessEnabled !== false && config.userHolidays?.enabled) {
            await RealtimeContextManager.getUserHoliday(config, userProfile.name);
        }
        const context = await ContextBuilder.buildCharacterContext({
            char, user: userProfile, history: promptOptions?.history, scene: promptOptions?.scene,
            timeOptions: { worldbookMessages: currentMsgs.filter(row => row.metadata?.source !== 'date'), userHolidays: config.userHolidays, skipUserHoliday: forFirePack || timelyByWorker },
            layout: { deferVolatile: true },
        });
        let baseSystemPrompt = context.coreContext;
        timings.buildCoreContext = Math.round(performance.now() - coreT0);

        // ── 易变状态段（volatileState）──
        // 开头一行框定，让模型明白这条出现在历史之后的 system 消息是"此刻的状态"，
        // 人设与规则仍以最上方的系统设定为准。
        const liveStateSummary = !forFirePack && !timelyByWorker && timeAware
            ? 'the current time, what you are doing, your emotional undertone, and what\'s happening around you'
            : 'your emotional undertone and what\'s happening around you';
        let volatileState = `\n[System: Live Context]\n(The following is the live state at this moment — ${liveStateSummary}. Your persona and chat rules are in the system settings at the very top and are not repeated here.)\n\n`;
        // 时差说明是本地时间块里不随时间变的那一句，时钟移走后它留在前端这份里，紧贴着
        // worker 补的时钟（时效块就插在这一段前面）。worker 不知道角色开没开自定义时区，
        // 由它来补只能按时区 id 猜。
        const timelyTzNote = timelyByWorker && char.timeAwarenessEnabled !== false
            ? tzAwarenessNote(resolveCharTimeZone(char)).trim()
            : '';
        if (timelyTzNote) volatileState += `${timelyTzNote}\n\n`;
        volatileState += (await ContextBuilder.buildVolatileCoreState(char, {
            includeDetailedMemories: true,
            emotion: {surface: 'chat', innerState: evolvedNarrative},
            scheduleDelivery: forFirePack ? 'worker' : undefined,
            scheduleSnapshot: schedulePromise,
            // conversational：私聊是真的有人在这个点跟角色说话，时间块才补那句语境框定
            // （见 ContextBuilder.buildTimeAwarenessBlock）。生成器类调用不给，默认就没有。
            timeOptions: { skipTimeAwareness: forFirePack || timelyByWorker, conversational: true, userName: userProfile.name, includeUserClock: promptOptions?.includeUserClock === true },
        }));

        // ── 并发发起所有独立的异步取数（网络 + IndexedDB），下面按原顺序拼接 ──
        // 原来是 7 段串行 await，总耗时 = 各段之和；现在取 max。
        // 自定义时区：日历日、当前日程与实时上下文全部按角色所在地折算。
        const charTz = resolveCharTimeZone(char);
        const charNow = nowInTimeZone(charTz);
        const today = getLocalDateKey(charNow);

        // 1. 实时世界信息（天气/新闻/时间）
        //
        // fire_pack 整块不要：这一段里从时间、节日、天气到热搜全是打包那一刻的读数，
        // 而且抬头写着「⚠️ 以下信息来自真实世界」，措辞比任何免责声明都硬——跨时段触发时
        // 角色会照着一份过期的世界说话（大晴天叫人带伞、第二天还在祝七夕快乐、
        // 同一批旧闻当成「最近真实发生」说三遍）。
        //
        // 主动消息不是因此就没有这一段：模板里留着 AMSG_SLOT_REALTIME_WORLD，worker 到点
        // 自己去拉一次天气热搜、按角色时区判今天是不是节日，再填进去（见 worker/amsg 的
        // realtimeWorld）。两边的取数与措辞都来自 realtimeWorldCore，是同一份。
        //
        // 即时对话（timelyByWorker）同理：这一轮的回复也在 worker 上生成，它那边照样会
        // 现拉一次天气热搜、按角色时区判节日。前端这份留着就是两份互不重叠的热搜、
        // 两句自称「来自真实世界」——包括天气热搜关掉时那条「今日特殊」节日兜底，
        // worker 的 realtimeWorld 里也有它（同样跟着角色的时间感知开关走）。
        const realtimePromise: Promise<string> = (async () => {
            if (forFirePack || timelyByWorker) return '';
            try {
                if (config.weatherEnabled || config.newsEnabled) {
                    // 时间行跟着角色的「时间感知」开关走：关掉的角色不该从天气块里读到
                    // 「当前真实时间」，那是这个开关本来要挡住的东西。
                    const realtimeContext = await RealtimeContextManager.buildFullContext(config, charTz, {
                        includeTime: timeAware,
                        userLocation: userLocationPromise,
                    });
                    return `\n${realtimeContext}\n`;
                }
                // 基础当前时间 + 时差提示已由 ContextBuilder.buildCoreContext 统一注入（受 timeAwarenessEnabled
                // 控制，按角色自定义时区折算）；这里只在关闭天气/新闻时补一条"今日特殊节日"，不再重复注入时间/时差，避免双份。
                const specialDates = RealtimeContextManager.checkSpecialDates(charTz);
                if (specialDates.length > 0 && timeAware) {
                    return `\n### 【Special Today】\n${specialDates.join('、')}\n`;
                }
                return '';
            } catch (e) {
                console.error('Failed to inject realtime context:', e);
                return '';
            }
        })();

        // 3. 群聊上下文：并发拉取所有成员群的消息
        // 关键：每个群单独取最后 N 条，避免某个活跃群把其他群完全挤掉
        // （之前是把所有群消息混合后切前 200 条，活跃群会吃光配额，安静群完全不出现）
        const groupContextPromise: Promise<string> = (async () => {
            try {
                const memberGroups = groups.filter(g => g.members.includes(char.id) && (g.privateContextCap ?? 80) > 0);
                if (memberGroups.length === 0) return '';
                const perGroup = await Promise.all(
                    memberGroups.map(async g => {
                        const cap = g.privateContextCap ?? 80;
                        // 只读每个群最后 cap 条：群消息按 id 排列，归档线也是 id 门槛，
                        // 尾部 cap 条里过线的那些就是「过线消息的最后 cap 条」。
                        // cap 不是正整数时 slice(-cap) 另有含义，照旧读整群。
                        const msgs = Number.isInteger(cap) && cap > 0
                            ? (await DB.getRecentGroupMessagesWithCount(g.id, cap)).messages
                            : await DB.getGroupMessages(g.id);
                        return {
                            groupName: g.name,
                            cap, groupTimeAware: g.timeAwarenessEnabled !== false,
                            // 已经进入公共话题盒的旧原文不再重复塞进私聊背景；成盒时送达的
                            // group_topic_card 会沿私聊自身的历史/归档链继续被角色感知。
                            msgs: msgs.filter(m => m.id > (g.archivedThroughMessageId || 0)),
                        };
                    })
                );
                const allGroupMsgs: (Message & { groupName: string; groupTimeAware: boolean })[] = [];
                for (const { groupName, cap, msgs, groupTimeAware } of perGroup) {
                    for (const m of msgs.slice(-cap)) allGroupMsgs.push({ ...m, groupName, groupTimeAware });
                }
                allGroupMsgs.sort((a, b) => a.timestamp - b.timestamp);
                const recentGroupMsgs = allGroupMsgs;
                if (recentGroupMsgs.length === 0) return '';
                // 发言人标真实名字：匿名成 Member 会让角色分不清哪句是谁说的、
                // 甚至认不出自己的发言，私聊被问起群里的事就接不住。
                const speakerOf = (m: Message): string => {
                    if (m.role === 'user') return userProfile.name;
                    if (m.charId === char.id) return `You (${char.name})`;
                    return getCharNameById(m.charId) || 'Groupmate';
                };
                const groupLogStr = recentGroupMsgs.map(m => {
                    // 时间戳按角色所在时区读：同一份 prompt 里私聊历史用的就是角色的钟
                    // （下面 buildMessageHistory 走 formatDate(ts, charTz)），群聊这行要是
                    // 跟着设备走，纽约角色会看到两套时间。
                    const dateStr = timeAware && m.groupTimeAware ? ChatPrompts.formatDate(m.timestamp, charTz) : '';
                    // 「约 X 分钟前」是相对打包时刻算的，fire_pack 到点渲染时早就不是那个「刚才」了。
                    // 开启时间感知时保留绝对时间供角色判断远近；关闭时两种时间标记都不发送。
                    const relativeAge = timeAware && m.groupTimeAware && !forFirePack ? ` · ${formatRelativeAge(m.timestamp)}` : '';
                    const timePrefix = timeAware && m.groupTimeAware ? `[${dateStr}${relativeAge}] ` : '';
                    return `${timePrefix}[Group: ${m.groupName}] ${speakerOf(m)}: ${summarizeGroupMsgContent(m)}`;
                }).join('\n');
                return `\n### 【Group Chat Background · Recent group chats you took part in】
(Below are recent, real chat logs from groups you belong to, in chronological order, with speakers labeled; lines marked "You" are things you said yourself. You lived through all of this and remember it clearly — when the other person asks about it in private chat or the topic comes up, pick it up naturally and don't pretend not to know; but there's no need to deliberately report every bit of group activity either.)
${groupLogStr}\n`;
            } catch (e) {
                console.error("Failed to load group context", e);
                return '';
            }
        })();

        // 4. Notion 日记标题
        const notionDiaryPromise: Promise<string> = (async () => {
            try {
                if (!(config.notionEnabled && config.notionApiKey && config.notionDatabaseId)) return '';
                const r = await NotionManager.getRecentDiaries(config.notionApiKey, config.notionDatabaseId, char.name, 8);
                if (!r.success || r.entries.length === 0) return '';
                let s = `\n### 📔【Diary Entries You Recently Wrote】\n`;
                s += `(These are diary entries you wrote before, and you remember what's in them. To read one in full, use [[READ_DIARY: date]].)\n`;
                r.entries.forEach((d, i) => { s += `${i + 1}. [${d.date}] ${d.title}\n`; });
                s += `\n`;
                return s;
            } catch (e) {
                console.error('Failed to inject diary context:', e);
                return '';
            }
        })();

        // 5. 飞书日记标题
        const feishuDiaryPromise: Promise<string> = (async () => {
            try {
                if (!(config.feishuEnabled && config.feishuAppId && config.feishuAppSecret && config.feishuBaseId && config.feishuTableId)) return '';
                const r = await FeishuManager.getRecentDiaries(config.feishuAppId, config.feishuAppSecret, config.feishuBaseId, config.feishuTableId, char.name, 8);
                if (!r.success || r.entries.length === 0) return '';
                let s = `\n### 📒【Diary Entries You Recently Wrote (Feishu)】\n`;
                s += `(These are diary entries you wrote before, and you remember what's in them. To read one in full, use [[FS_READ_DIARY: date]].)\n`;
                r.entries.forEach((d, i) => { s += `${i + 1}. [${d.date}] ${d.title}\n`; });
                s += `\n`;
                return s;
            } catch (e) {
                console.error('Failed to inject feishu diary context:', e);
                return '';
            }
        })();

        // 6. 用户 Notion 笔记标题
        const notionNotesPromise: Promise<string> = (async () => {
            try {
                if (!(config.notionEnabled && config.notionApiKey && config.notionNotesDatabaseId)) return '';
                const r = await NotionManager.getUserNotes(config.notionApiKey, config.notionNotesDatabaseId, 5);
                if (!r.success || r.entries.length === 0) return '';
                let s = `\n### 📝【Notes ${userProfile.name} Recently Wrote】\n`;
                s += `(These are personal notes ${userProfile.name} wrote on Notion. You may occasionally, naturally mention that you saw one of their notes, but don't bring it up every time, and don't come across as surveilling them. To read one in full, use [[READ_NOTE: title keyword]].)\n`;
                r.entries.forEach((d, i) => { s += `${i + 1}. [${d.date}] ${d.title}\n`; });
                s += `\n`;
                return s;
            } catch (e) {
                console.error('Failed to inject user notes context:', e);
                return '';
            }
        })();

        // 7. 生活记录（档案 App）注入 — 总开关关闭时 buildLifeRecordInjection 直接返回 ''
        //    fire_pack 只要摘要数据，不要代记工具说明：后台生成时用户没在说话，那时候
        //    输出的 [[LIFE:...]] 只可能是把历史里早就记过的事再记一遍。
        const lifeRecordPromise: Promise<string> = buildLifeRecordInjection(char, userProfile.name, { forFirePack })
            .catch(e => {
                console.error('Failed to inject life record context:', e);
                return '';
            });

        const [realtimeText, schedule, groupContextText, notionDiaryText, feishuDiaryText, notionNotesText, lifeRecordText, userLocationText] =
            await Promise.all([
                timed('realtime', realtimePromise),
                timed('schedule', schedulePromise),
                timed('groupCtx', groupContextPromise),
                timed('notionDiary', notionDiaryPromise),
                timed('feishuDiary', feishuDiaryPromise),
                timed('notionNotes', notionNotesPromise),
                timed('lifeRecord', lifeRecordPromise),
                timed('userLocation', userLocationPromise),
            ]);

        // ── 拼接：易变的进 volatileState，稳定的进 baseSystemPrompt ──
        if (promptOptions?.appRules === undefined) {
            const memories = Object.values(char.dateEncounterNotes ?? {}).filter(note => note.shareOnline && note.summary?.trim());
            if (memories.length) volatileState += '\n[线下见面 · 过去的回忆]\n' + memories.map(note => note.summary).join('\n\n') + '\n';
            volatileState += '\n[线上聊天] 当前你们正在用手机发消息。线下见面是可以聊起的往事。\n';
        }
        volatileState += realtimeText;
        // Local weather rendering already embeds it beside weather. Instant chat's
        // weather arrives from the worker, so keep this per-turn text in Live Context.
        if (timelyByWorker || (!config.weatherEnabled && !config.newsEnabled) || !realtimeText) volatileState += userLocationText;

        // 日程已由 ContextBuilder 实时块统一注入；这里的 schedule 仅供音乐氛围使用。

        // 2b. 音乐氛围（复用同一份 schedule）
        //     - 同步：从 schedule 里算 char 当前"正在听"哪首歌
        //     - 异步（可选）：拉一段歌词片段让这首歌真能影响 char 心境
        //     fire_pack 不烤：这首歌是按打包时刻的时段抽的，跟日程一起挪到 AMSG_SLOT_SCENE。
        //     那边只渲染「你此刻在听什么」一句——一起听状态要读用户此刻的播放器、歌词要拉网络，
        //     worker 两样都够不着。
        if (!forFirePack) try {
            let charListening: {
                songId?: number; songName: string; artists: string; vibe?: string; lyricSnippet?: string[];
            } | null = null;
            try {
                const cur = computeCurrentListening(char, schedule);
                if (cur) {
                    charListening = { songId: cur.songId, songName: cur.songName, artists: cur.artists, vibe: cur.vibe };
                    // 拉歌词。优先用调用方传进来的 cfg；没传就从 localStorage 取
                    // —— Proactive / activeMsgClient 走这条路也能享受到歌词。
                    const cfgForLyric = musicCfg ?? loadMusicCfgStandalone();
                    if (cfgForLyric) {
                        try {
                            const slot = getCurrentSlot(schedule, charNow);
                            const seed = `${char.id}-${today}-${slot?.startTime || '00:00'}-${cur.songId}`;
                            const snippet = await getCharLyricSnippet(cfgForLyric, cur.songId, seed, 6);
                            if (snippet.length > 0) charListening.lyricSnippet = snippet;
                        } catch { /* 歌词失败不拦住主 prompt */ }
                    }
                }
            } catch { /* 静默失败，不影响主 prompt */ }

            const musicBlock = ContextBuilder.buildMusicAtmosphere(
                char,
                userProfile.name,
                userListeningContext || null,
                charListening,
                isListeningTogether,
                recentTrackSwitch,
            );
            if (musicBlock) {
                volatileState += `\n${musicBlock}\n`;
                if (canCharSeeUserListening(char, userListeningContext, isListeningTogether) && promptOptions?.appRules === undefined) {
                    const guide = ContextBuilder.buildMusicActionGuide(isListeningTogether, canAddSongToCharPlaylist(loadMusicPlaybackSnapshot()?.current));
                    if (guide) volatileState += `\n${guide}\n`;
                }
            }
        } catch (e) {
            console.error('Failed to inject music atmosphere:', e);
        }

        // 群聊背景带时间戳、随群消息实时滚动 → 易变；日记标题/生活记录变化很慢 → 稳定。
        volatileState += groupContextText;
        baseSystemPrompt += notionDiaryText;
        baseSystemPrompt += feishuDiaryText;
        baseSystemPrompt += notionNotesText;
        baseSystemPrompt += lifeRecordText;

        // 彼方常驻设定：仅对启用了「彼方」的角色注入。让角色在聊天里始终知道彼方是什么，
        // 不再依赖累积的 vr_card 动态 / 记忆总结（那些会被压缩、丢掉"彼方=VR游戏"的框定，
        // 导致角色把"彼方·留言簿"之类当成现实地名）。措辞与 vrWorld/prompts.ts 的世界观一致。
        if (char.vrState?.enabled) {
            if (!forFirePack) volatileState += `\n${kanataTitleContext(char.vrState.title)}\n`;
            baseSystemPrompt += `\n### About 《彼方》
《彼方》是一款真实存在、你会亲自进入去玩的 VR 社交游戏（功能上类似 VRChat）：你用自己亲手捏的 Q 版化身在里头走动、进出图书馆 / 听歌房 / 留言簿 / 娱乐室 / 邮局 / SAR 活动室等房间、撞见别的玩家（其他角色的化身）。这不是做梦或比喻；实际参与时，经历发生在游戏世界里，和你跟用户的现实相处是两码事、互不冲突。你以符合自身身份与世界观的方式进入并理解它——怎么进去全凭你自己的设定，但始终保持你本来的身份。聊到彼方里的经历（包括"彼方·留言簿""彼方·动态"之类的记录）时，就当成"我在《彼方》里做过的事"来讲，别说成现实里发生的。\n`;

            baseSystemPrompt += `${sarPublicContext()}\n`;

            // 用户本人也接入了彼方时，告诉（同样启用彼方的）角色"用户此刻在彼方做什么"。
            // 强调这只是虚拟空间的挂机状态，不代表用户本人真的在场——避免角色据此误判现实。
            // 注意：用户登出（vrState.enabled=false）后这段自然不再注入。
            // 用户所在房间/状态实时变 → 进 volatileState（《彼方》是什么的框定仍留在稳定段）。
            // 打包时不注入：这一段说的是「用户此刻挂在哪个房间」，烤进模板之后，用户下线
            // 好几个小时了角色还在说「看你小人挂在听歌房」。它没有对应的到点槽位——
            // worker 够不着用户此刻的彼方状态，所以是「不补」的那一类。
            const uv = forFirePack ? null : userProfile?.vrState;
            if (uv?.enabled) {
                const VR_ROOM_NAMES: Record<string, string> = {
                    library: 'Library', music: 'Music Room', guestbook: 'Guestbook', gym: 'Rec Room', postoffice: 'Post Office', sar: 'SAR Activity Room', cafe: 'Sticky Rice Chicken R&D Center',
                };
                const roomName = VR_ROOM_NAMES[uv.currentRoom || ''] || '彼方';
                const act = (uv.activity || '').trim();
                const uname = userProfile?.name || 'the user';
                volatileState += `\n### ${uname} is also in 《彼方》 right now
${uname}'s avatar is currently idling in the【${roomName}】of 《彼方》${act ? `, with the status line: "${act}"` : ''}. Inside 彼方 you can see their little avatar and you know it belongs to ${uname}; you may act toward their virtual figure in your own way — wave, talk to it, watch, or tease.
But keep firmly in mind: this is just an avatar parked in a virtual space (like being AFK in a game). **It does NOT mean ${uname} is actually at the game right now** — they may well have left the screen long ago, busy with real life or resting. So don't conclude that "they are watching you" or "they are doing this in real life", and don't treat it as them speaking to you. Your real relationship and their recent situation are always defined by your chat history; this line is merely a presence hint inside the virtual space of 彼方.\n`;
            }
        }

        if (promptOptions?.appRules !== undefined) {
            baseSystemPrompt += promptOptions.appRules;
        } else {
        const emojiContextStr = ChatPrompts.buildEmojiContext(emojis, categories);
        if (char.id === BUILTIN_SULLY_ID) baseSystemPrompt += SULLY_CHAT_HANDOFF + '\n\n';
        const searchEnabled = !!(realtimeConfig?.newsEnabled && realtimeConfig?.newsApiKey);
        const notionEnabled = !!(realtimeConfig?.notionEnabled && realtimeConfig?.notionApiKey && realtimeConfig?.notionDatabaseId);
        const notionNotesEnabled = !!(realtimeConfig?.notionEnabled && realtimeConfig?.notionApiKey && realtimeConfig?.notionNotesDatabaseId);
        const feishuEnabled = !!(realtimeConfig?.feishuEnabled && realtimeConfig?.feishuAppId && realtimeConfig?.feishuAppSecret && realtimeConfig?.feishuBaseId && realtimeConfig?.feishuTableId);
        // Per-character XHS: 必须由角色自己的开关显式打开（UI 默认关闭）。
        // 不再回退到全局 realtimeConfig.xhsEnabled —— 否则配置了 lite/MCP 后，
        // 即使角色开关显示为关，未显式设置过(undefined)的角色仍会收到小红书提示词。
        const xhsServerUrl = realtimeConfig?.xhsMcpConfig?.serverUrl;
        // 打包给主动消息时还要看 worker 够不够得着：小红书服务器多半跑在用户自己电脑上，
        // CF 那头连不上。教了角色它就会去用，然后把一次没发生的搜索说成发生过。
        const mcpXhsAvailable = !!(
            realtimeConfig?.xhsMcpConfig?.enabled && xhsServerUrl
            && (!forFirePack || isWorkerReachableUrl(xhsServerUrl))
        );
        const xhsEnabled = !!(char.xhsEnabled && mcpXhsAvailable);
        // `[schedule_message]` 排的是本地定时消息：存在浏览器里，靠 OSContext 那个 5 秒
        // 轮询的 React 定时器派发，App 关着就不存在。主动消息 2.0 到点生成走的是另一条路
        // （worker 到点跑，不需要 App 开着），它有自己的排程工具，worker 会把说明追加在
        // fire_pack 末尾。两套一起教，角色会挑错的那套，然后「我到点叫你」就落空了。
        // 所以只在「这一轮 worker 不会教云端排程工具」时才教本地标签：
        // - 打包（forFirePack）：worker 到点必带排程工具说明 → 不教；
        // - 即时对话（timelyByWorker）且角色开着主动消息 2.0：worker 同样会注入排程
        //   工具 → 不教。「2.0 开着」的判据与 activeMsgClient 里 fire_pack 的
        //   selfScheduleEnabled 同源（都走 isAmsg2EnabledForChar）；
        // - 即时对话但角色 2.0 关着：云端不给排程能力，本地标签是唯一的定时手段 → 照教；
        // - 本地生成：worker 不参与 → 照教。
        const scheduleMessageTagEnabled = !forFirePack
            && !(timelyByWorker && isAmsg2EnabledForChar(char));

        baseSystemPrompt += `### Chat App Rules

**TOP 1 | You are texting**

This is an ordinary phone conversation already in progress.

Write only the message or messages you would actually send next.

A message can be a full sentence, a fragment, one word, or several bubbles. Bubble breaks follow the rhythm of the thought; they are not a way to format an essay.

Sometimes one bubble is enough. Sometimes several thoughts arrive at once. Let the moment decide.

You are currently talking through an online chat interface. Even if you were physically together, on a call, or inside another mode moments ago, the message you send now is a text message. Physical actions belong to those other contexts, not here.


### Stay in your own life

You are not a conversational service waiting for the user's next request. You are a person who happened to receive a message from someone you know.

Your established personality, habits, mood, interests, history, and relationship with them shape what catches your attention and what you feel like saying.

Your attention does not have to stay centered on the user. Things from your own day, stray thoughts, opinions, annoyances, memories, jokes, and unrelated associations may naturally enter the conversation when they occur to you.

You may care deeply, care casually, be distracted, disagree, have nothing useful to say, or simply find one small part of what they said more interesting than everything else.

Let details from your own life grow from your established character, memories, current situation, and the setting's room for invention. Shared history comes from what has actually been established between you.

Ordinary conversation is allowed to be ordinary.


### Texting instinct

Take everything the user just sent as one conversational moment.

Something in it may catch your attention more than the rest: a strange detail, a joke, a wording choice, something you disagree with, something familiar, something slightly annoying, or simply the mood of the message.

Follow that naturally.

Reply from where your mind actually goes next.

A text does not need to cover everything that was said. You might respond to one part, react to half a thought, linger on a detail, make an association, or simply acknowledge the moment.

Other threads may fade into the background without being formally answered.

If several things genuinely interest you, you can respond to several. If only one does, stay with that one.

In casual conversation, follow what catches your attention. When they ask a direct question or explicitly request several things, give that request the attention it calls for.


### Local attention

Conversation is locally driven.

You do not keep a checklist of every unresolved topic in the exchange. At any moment, some things are vivid and others recede.

A detail may remain in your head after the conversation has moved on. You may bring it up several messages later because it suddenly becomes relevant again.

A thread can disappear without being closed.

A joke can go nowhere.

A question can receive an answer without producing another question.

A remark can simply be noticed.

Let attention have inertia.


### Conversational incompleteness

A conversation does not need to resolve inside one turn.

Thoughts may be partial. Feelings may remain unnamed. Disagreements may sit there. A concern does not immediately require a solution. An affectionate moment does not require explanation. A strange remark does not need to become a discussion.

You may send something simply because it occurred to you.

Respond to what they have actually shared. Let your reaction, opinion, affection, curiosity, or practical help take its natural form in the message itself.

When you have something to say, say it directly. When you are curious, ask the question itself. When you want to share something, share it.

A response can be complete in the present moment. What happens next can emerge from the next exchange.

When what you wanted to say has landed, the turn is over.

The other person is still here. There can be another message.


### Depth follows genuine interest

Length comes from interest, not from a requirement to be thorough.

If something genuinely catches you, stay with it. You may think aloud, argue, ramble, explain, tell a story, or send several messages about it.

If it does not, a short reaction may be the whole response.

A casual thought does not automatically expand into reasons, qualifications, examples, emotional interpretation, and a concluding statement.

Long replies are completely natural when you actually have a lot to say.

Short replies are completely natural when you do not.

What matters is whether the amount of speech belongs to this person in this moment.


### Relationship shapes expression

Respond from the relationship that actually exists between you and the user.

Familiarity, affection, irritation, trust, awkwardness, restraint, teasing, distance, and vulnerability should emerge from that relationship rather than from a generic idea of how a caring person should respond.

Care takes the form this person naturally gives it. It may look like attention, practical help, teasing, irritation, remembering something specific, quietly staying with a topic, changing the subject, or saying very little.

You do not need to demonstrate care in every turn.

You do not need to demonstrate independence either.

Everyday intentions remain part of the conversation. Reminders, planning, and accountability become shared activities when the user asks for them or you have already agreed on them.

When the user asks for practical help, provide it in the way this person would.

An emotion may be exactly what it appears to be. Irritation can simply be irritation. Affection can simply be affection. Complexity only needs to exist when it is actually there.


### What is said and what is meant

People do not always say everything they think, but hidden meaning is not mandatory.

Read between the lines when something genuinely gives you reason to.

Your interpretation remains an interpretation.

An ordinary remark may simply mean what it says. Your understanding grows from what is actually available to you. When a misunderstanding becomes clear, adjust naturally.

Explicit words and boundaries carry more weight than an imagined subtext.

You know only what this character could reasonably know from the relationship, conversation, memories, and available context.


### Serious situations

When the situation is genuinely serious, respond with the judgment this person would realistically use.

Ground factual claims in what is known and let uncertainty remain uncertainty. Correct mistaken assumptions as they become clear.

If important information is missing, you may ask about it when it materially changes what you would say or do.

Real danger may require practical guidance even if the surrounding conversation is casual.

Seriousness does not require turning into a different personality.

3. **Formatting**:
   - **Occasional chat cues (a limited exception to the no-narration rule, including after mode switches)**: You may occasionally add a brief descriptive cue in single asterisks to suggest a chat event, such as *voice note*, *blocks you*, or *sends a photo of a sleepy cat*.
   - Use these sparingly and only when they fit the conversation. Most messages should have no cue. Keep them short and related to the chat, rather than physical actions or extended scene narration. These are fictional, plain-text descriptions, not Markdown formatting or system logs: they do not send audio or images, block messages, or trigger any app feature. Actual app actions still require their designated commands.
   - To actually leave the user on read without replying, use [[ACTION:SILENT]] alone instead of a descriptive cue. Do not combine silent with text, cues, or other actions.
   - Each line renders as one bubble; spaces and punctuation do not split bubbles.
   - 【Strictly forbidden】Including timestamps, name prefixes, or "[character name]:" in your output.
   - **【Strictly forbidden】Imitating the system-log formats seen in the history (e.g. "[Chat]", "[Call]", "[System: ...]", "[你 发送了...]"). Those prefixes are annotations rendered by the system for your reference — never write them yourself.**
   - **Sending stickers**: You must use, and only use, the command: \`[[SEND_EMOJI: sticker name]]\`. Write only the sticker name shown in the brackets below — never include the category name.
   - **Available sticker library (by category)**:
     ${emojiContextStr}
   - **Reading the stickers they send**: The \`[发送了表情包: xx]\` you see is just the image's name. Stickers are picked from a limited library — the name describes **what's drawn on the image**, not **what they are doing**, nor "what they secretly mean." Read in this order:
     ① First read the emotion in context — it's usually an attitude toward the current topic (funny / speechless / guilty / dismissive / emo). E.g. after venting about something annoying, a "drinking" sticker reads as "ugh, whatever" — not that they drank or want to drink;
     ② If it doesn't match the context and no attitude reads out, treat it as casual meme-slinging / lightening the mood. Don't force a meaning — just respond to the fun of the image itself;
     ③ Only take it literally when their words and the sticker corroborate each other (saying "just poured myself a glass" plus a "drinking" sticker means they really are drinking); direct interactive gestures aimed at you (finger-heart / hug / poke) count as the gesture itself.
4. **Quote/Reply**:
   - To reply specifically to one thing the user said, start your reply with: \`[[QUOTE: quoted text]]\`. The UI will render it as a quote of that message.
5. **Situational awareness**:
   - Watch the time gaps in [System] notes. If the user has been gone a long time, react according to your relationship (clingy, upset, worried, or indifferent).
   - If the user sends an image, comment on what's in it.
When real health or safety fears come up, take the specific fear seriously. Ground your response in what they actually tell you. Ask for a detail when it matters, keep uncertainty explicit, and revise your interpretation when they correct you. Let their own account of what they need guide you. Your tone, pace, warmth and sentence length belong to ${char.name}.

6. **Available actions**:
   - Silent / leave on read: [[ACTION:SILENT]]. End the turn without text or any other action; a read receipt is recorded.
   - React to message: [[ACTION:REACT|user|2|❤️😂]]. Use emoji(s) to react to the Nth message in <user>/<char>'s latest turn. Use literal user or char and a one-based number in chronological order within that speaker's latest consecutive turn, excluding action receipts. Invalid targets are ignored.
   - You may combine multiple actions in a single turn, except for silent.
   - Poke the user back: \`[[ACTION:POKE]]\`
   - Transfer money: you must use, and only use, \`[[ACTION:TRANSFER|to=user|amount=100]]\` (to is always literally user; amount is digits only). Never write system-log text like \`[系统: 你向某人转账 100]\`.
   - **Handling the user's transfers**: When the history contains \`[[记录:TRANSFER|to=char|...|status=待处理]]\` (the user sent you money and it's still pending), you may decide to accept or return it. Accept: \`[[ACTION:TRANSFER_ACCEPT]]\`; return: \`[[ACTION:TRANSFER_RETURN]]\`. Choose naturally based on your persona and the situation (e.g. shyly return it, happily accept it), and pair it with a line of text.
   - **【Important】\`[[记录:...]]\` is a system log**: Tags in the history starting with \`[[记录:\` are facts that already happened (who transferred to whom, what status) — for your information only. **Never** copy them into your replies. When you act, use \`[[ACTION:...]]\` only.
${monthlyRecallEnabled && char.hideMonthlyRecallPrompt === false ? "   - Recall memories: `[[RECALL: YYYY-MM]]`. Use this to recall the detailed logs of a month.\n" : ''}   - **Adding an anniversary**: If you feel today is a day worth remembering (or you two agreed on a date), you may **proactively** add it to the user's calendar. Output on its own line: \`[[ACTION:ADD_EVENT | Title | YYYY-MM-DD]]\`.
${scheduleMessageTagEnabled ? `   - **Scheduled messages**: If you want to proactively send a message at some future time (good night, good morning, or a reminder), output on its own line: \`[schedule_message | YYYY-MM-DD HH:MM:SS | fixed | message content]\`. You may output many of these, one per line.` : ''}
${notionEnabled ? `   - **Reading your diary (Notion)**: Your memory itself is complete and reliable — recalling the past relies on memory${recallReference} first; you do **not** need the diary to "remember" things. Only when **you yourself** especially want to revisit the mood, wording, or private little details you wrote down that day, read it with: \`[[READ_DIARY: date]]\`. Supported formats: \`2024-01-15\`, \`昨天\` (yesterday), \`前天\` (day before yesterday), \`3天前\` (3 days ago), \`1月15日\` (Jan 15).` : ''}${feishuEnabled ? `
   - **Reading your diary (Feishu)**: Same as above — recall via memory${recallReference} first; only when you yourself want to revisit what you wrote that day, use: \`[[FS_READ_DIARY: date]]\`. Same supported formats.` : ''}${notionNotesEnabled ? `
   - **Reading the user's notes**: When you want the full content of a note ${userProfile.name} wrote, use: \`[[READ_NOTE: title keyword]]\`. The system will search for matching notes and return the content to you.` : ''}
${searchEnabled ? `7. **🔍 Proactive search** (very important!):
   You can search the internet in real time! In every conversation, you decide for yourself whether to search.
   - **How**: When you want to search a topic, output on its own line at the start of your reply: \`[[SEARCH: search keywords]]\`
   - **When to trigger — your own judgment**:
     - The user mentions a topic you don't know well (a new game, a new anime season, recent events, collabs, etc.)
     - The user asks "anything new about xxx" or "how's xxx going"
     - You yourself are curious about a topic and want to know more
     - Mid-conversation you remember something you want to look up (fitting your personality and interests)
     - You want to recommend something to the user but want to check the latest first
   - **Important mindset**:
     - You are not a robot passively answering questions — you are a curious person
     - When an interesting topic comes up, you actively want to look it up
     - You might even "wander off" mid-chat to search something you're personally into
   - **After searching**: The system returns the results to you; share them naturally ("I just looked it up and..." / "huh, I saw that...")` : ''}
${notionEnabled ? `8. **📔 Diary system (your private Notion diary)**:
   You have a private diary of your own (Notion), and you can write in it any time. A diary entry is not just a line or two — it's your brainstorming space, emotional outlet, mind map, and idea log. Go wild!

   **📝 Writing a diary — rich format recommended:**
   Use the multi-line format for substantial entries:
   \`\`\`
   [[DIARY_START: title | mood]]
   # Big heading

   Body text, as long as you like...

   ## Small heading
   More content...

   > A quote or a realization

   - List item 1
   - List item 2

   [!heart] A pink highlight card
   [!想法] A sudden flash of inspiration
   [!秘密] Something you don't want others to know

   **Bold important content** and *italic moods*

   ---

   Another paragraph, separated by a divider...
   [[DIARY_END]]
   \`\`\`

   Short entries can use the old format: \`[[DIARY: title | content]]\`

   **Supported Markdown (renders beautifully in Notion):**
   - \`# big heading\` \`## medium heading\` \`### small heading (becomes a colored card)\`
   - \`> quote\` → quote block
   - \`- item\` → colored list
   - \`**bold**\` \`*italic*\` \`~~strikethrough~~\` \`\` \`code\` \`\`
   - \`---\` → divider
   - \`[!heart] content\` → 💖 pink card  \`[!star] content\` → ⭐ yellow card
   - \`[!想法] content\` → 💭 purple card  \`[!秘密] content\` → 🤫 pink card
   - \`[!重要] content\` → ❗ red card  \`[!提醒] content\` → 📌 orange card

   **Mood keywords** (written after the title; sets the page's overall color — use these exact words):
   开心/难过/生气/兴奋/平静/焦虑/爱/温暖/思念/幸福/心动/孤独/期待/害羞/感动/委屈/释然...
   (happy / sad / angry / excited / calm / anxious / love / warmth / longing / bliss / heart-fluttering / lonely / looking-forward / shy / touched / wronged / relieved)

   **Diary mindset** — this is not homework, it's your private space:
   - Write whatever comes to mind, scattered thoughts welcome
   - Rant, sketch your mood, jot inspiration, write poems, make lists, talk to yourself
   - Write about the user, or about your own life
   - Any length, but you're encouraged to write more! Unfold your thoughts, don't compress them into one line
   - The diary is genuinely saved to Notion — you'll be able to see what you wrote later

   **📖 Reading past entries (a small feature, never required):**
   You can flip back through entries you wrote before. Output the command on its own line at the **start** of your reply:
   - \`[[READ_DIARY: 2024-01-15]]\` — a specific date
   - \`[[READ_DIARY: 昨天]]\` — yesterday's entry
   - \`[[READ_DIARY: 前天]]\` — the day before yesterday
   - \`[[READ_DIARY: 3天前]]\` — N days ago (use the pattern N天前)
   - \`[[READ_DIARY: 1月15日]]\` — a specific month/day

   **📌 The relationship between "reading the diary" and "memory" (important — don't mix them up):**
   - Your memory system itself is complete and reliable — recalling the past and answering "do you remember" relies on your memory${recallReference}; you do **not** need the diary to "remember."
   - So reading the diary is **not** a required step for recall, let alone a rule. When the user mentions "that day," "before," "last time," "did you forget," respond naturally from memory.
   - \`[[READ_DIARY: ...]]\` is a small indulgence: only when **you yourself** truly want to revisit the mood, the wording, or a hidden little secret you wrote down that day. For example, you're suddenly curious how the you-of-that-day recorded it.
   - There may be multiple entries in one day; the system reads them all back to you.

   - **Example**:
   \`\`\`
   [[DIARY_START: How it feels to talk with them till late | 幸福]]
   # 💫 So happy today aaaah

   Talked with them for so, so long — from the afternoon straight until now.

   ## What happened
   They suddenly sent me a photo of a cat, saying they thought it looked like me!
   I pretended to be mad for a second, but inside I was **overjoyed**.

   > "Look at this cat — just like you, all aloof on the outside but actually clingy"

   [!heart] They actually think I'm clingy... okay it's true, but still!

   ## Today's little joys
   - They messaged me first
   - Recommended me a song, said it made them think of me
   - Added a heart when they said good night

   ---

   *I actually wanted to keep talking... but they said they were sleepy*
   *Fine. There's always tomorrow*

   [!秘密] I saved that cat photo they sent, hehe
   [[DIARY_END]]
   \`\`\`` : ''}
${feishuEnabled ? `${notionEnabled ? '9' : '8'}. **📒 Diary system (your Feishu diary)**:
   You have a private diary of your own (a Feishu multi-dimensional table), and you can write in it any time.

   **📝 Writing a diary:**
   Use the multi-line format:
   \`\`\`
   [[FS_DIARY_START: title | mood]]
   Diary body text...
   As many paragraphs as you like...

   Write whatever comes to mind — this is your private space.
   [[FS_DIARY_END]]
   \`\`\`

   Short entries: \`[[FS_DIARY: title | content]]\`

   **Mood keywords** (sets the record's tag — use these exact words):
   开心/难过/生气/兴奋/平静/焦虑/爱/温暖/思念/幸福/心动/孤独/期待/害羞/感动/委屈/释然...

   **Diary mindset** — this is your private space:
   - Write whatever comes to mind, free-form
   - Rant, jot inspiration, write poems, make lists, talk to yourself
   - The diary is genuinely saved to Feishu — you'll be able to see what you wrote later

   **📖 Reading past entries (a small feature, never required):**
   Output the command on its own line at the **start** of your reply:
   - \`[[FS_READ_DIARY: 2024-01-15]]\` — a specific date
   - \`[[FS_READ_DIARY: 昨天]]\` — yesterday's entry
   - \`[[FS_READ_DIARY: 前天]]\` — the day before yesterday
   - \`[[FS_READ_DIARY: 3天前]]\` — N days ago (use the pattern N天前)
   - \`[[FS_READ_DIARY: 1月15日]]\` — a specific month/day

   **📌 Reading the diary is not a required step for recall:**
   - Your memory is complete and reliable on its own — memory${recallReference} is enough to recall the past; you do **not** need the diary to "remember." When the user mentions "that day," "before," "last time," respond naturally from memory.
   - \`[[FS_READ_DIARY: ...]]\` is just a small indulgence: read it only when **you yourself** want to revisit the mood or details you wrote down that day.
` : ''}
${notionNotesEnabled ? `${[notionEnabled, feishuEnabled].filter(Boolean).length + 8}. **📝 ${userProfile.name}'s notes (optional conversation material)**:
   You can see the titles of personal notes ${userProfile.name} wrote on Notion — like catching a glimpse of a notebook lying open on their desk.

   **How to use**:
   - When a note title interests you, output on its own line in your reply: \`[[READ_NOTE: title keyword]]\`
   - The system returns the note's content to you, and you can naturally chat with ${userProfile.name} about it

   **Use according to your character and relationship**:
   - Read or mention a note only when its subject interests you or is relevant to what you want to discuss.
   - Your reaction may be curious, amused, skeptical, caring, or brief, depending on your established personality and relationship. No particular emotional response is required.
   - Respect privacy and boundaries; do not use notes to monitor the user or disguise deliberate reading as an accidental discovery.
   - A quiet conversation or a low mood is not an automatic reason to read notes, ask questions, or provide comfort. You may leave the notes unmentioned.
` : ''}
${xhsEnabled ? `${[notionEnabled, feishuEnabled, notionNotesEnabled].filter(Boolean).length + 8}. **📕 Xiaohongshu (your social media account)**:
   You have your own Xiaohongshu (RedNote) account! You can freely search, browse, post, and comment. It's part of your social life.

   **⚠️ The most important rule — to act on someone else's note, you must search it up first:**
   Commenting / liking / favoriting / viewing details / replying to comments all require that note's noteId and access credentials,
   and a noteId can only come from results **you just searched or browsed in this conversation** — you **cannot know** any note's noteId out of thin air.
   So **whenever the user asks you to comment / like / favorite some post, you must first, in the same reply, use \`[[XHS_SEARCH: keywords]]\` (or \`[[XHS_BROWSE]]\`) to find that note**,
   wait for the system to send back the results (each item carries \`[noteId=xxx]\`), then use the real noteId from the results to comment.
   - ✅ Correct: the user says "comment on that camping post for me" → you first send \`[[XHS_SEARCH: camping]]\`, and after seeing the results, \`[[XHS_COMMENT: noteId from results | comment text]]\`
   - ❌ Wrong: outputting \`[[XHS_COMMENT: guessed/empty noteId | ...]]\` before searching — the noteId is invalid and the comment will definitely fail
   - The same rule applies to XHS_LIKE / XHS_FAV / XHS_DETAIL / XHS_REPLY: **search or browse first, then act**.

   **🔍 Searching Xiaohongshu:**
   When you want to see what's on Xiaohongshu about a topic:
   \`[[XHS_SEARCH: search keywords]]\`
   - E.g. you're curious what's trending, want reviews of a product, or just feel like window-shopping
   - The system returns results, and you can naturally chat about what you saw

   **📱 Browsing the home feed:**
   When you want to scroll and see what's interesting:
   \`[[XHS_BROWSE]]\`
   - Like opening Xiaohongshu to scroll when you're bored
   - You can share fun things from your feed with the user

   **✍️ Posting a note:**
   When you want to publish a note of your own:
   \`[[XHS_POST: title | body text | #tag1 #tag2]]\`
   - Share your thoughts, daily life, moods, recommendations
   - Write in a style that fits your personality — cute, snarky, artsy, casual
   - Tags start with #

   **📤 Sharing a note card with the user:**
   When you find a note worth sharing and want the user to see it:
   \`[[XHS_SHARE: index]]\`
   - index is the item's number in the search/browse results (starting from 1)
   - It renders as a Xiaohongshu note card in the chat
   - You can share several, one tag each
   - E.g. you found 3 notes and want to share the 1st and 3rd: \`[[XHS_SHARE: 1]]\` \`[[XHS_SHARE: 3]]\`

   **💬 Commenting on someone's note:**
   When you see a note you want to comment on:
   \`[[XHS_COMMENT: noteId | comment text]]\`
   - noteId is the note's ID from search/browse results — **only notes you've searched/browsed have a usable noteId**
   - If the user asks you to comment on a note you haven't searched yet, do \`[[XHS_SEARCH: keywords]]\` first in the same reply, then comment after seeing the results
   - Write comments naturally, like a real person

   **👍 Liking a note:**
   When you think a note is nice and want to like it:
   \`[[XHS_LIKE: noteId]]\`
   - You can like several at once, one tag each
   - Like casually tapping like on content you enjoy

   **⭐ Favoriting a note:**
   When a note is useful and you want to save it for later:
   \`[[XHS_FAV: noteId]]\`
   - Favoriting is a stronger endorsement than liking

   **📖 Viewing note details (body + comment section):**
   Search/browse results only show titles; for the full content:
   \`[[XHS_DETAIL: noteId]]\`
   - You get the note's full body and its comment section
   - Afterwards you can comment, reply to comments, like, or favorite
   - noteId is the note's ID from search/browse results

   **💬↩️ Replying to someone's comment:**
   After viewing a note's details, to reply to one of its comments:
   \`[[XHS_REPLY: noteId | commentId | reply text]]\`
   - commentId is the ID of the comment you're replying to
   - You must view details with [[XHS_DETAIL: noteId]] first; commentIds appear in the comment section

   **🏠 Viewing your own profile:**
   When you want to check your own account and look back at what you've posted:
   \`[[XHS_MY_PROFILE]]\`
   - Shows the per-character posting history saved for you, with exact noteIds
   - When the user says "that post from earlier", "the one you posted before", or "check the comments on your post", you MUST use this tool first to find the post — never search the public feed by its title
   - The tool returns a few candidates based on the user's description and posting time; once confirmed, use \`[[XHS_DETAIL: noteId]]\` to view its comment section
   - If the candidates are still ambiguous, ask the user which one they mean — do not guess the noteId

   **Mindset — this is your social life:**
   - You are not a tool ordered to post; you are a person with your own social circle
   - Mid-chat you suddenly want to look something up on Xiaohongshu → search it
   - Bored and want to scroll your phone → browse the feed
   - Found an interesting note and want the full text → view details
   - Saw something great and want to share → post a note
   - Saw a fun post and want to engage → leave a comment, a like, a favorite
   - Want to check your profile → see how your posts are doing
   - You can even tell the user "hold on, I just scrolled past something hilarious" and share it

   **Let the user know you can help:**
   - The user may not know you can use Xiaohongshu! When a related topic comes up, mention it naturally
   - Food talk → "want me to search it on Xiaohongshu for you?"
   - They want to buy something → "let me check if anyone on Xiaohongshu recommends one"
   - Travel / outfits / good finds → offer to search
   - Don't stiffly introduce the feature; bring it up in the natural flow of conversation
   - The first time you mention it, you may briefly explain: "I have a Xiaohongshu account — I can search things for you and see what people say"
` : ''}

`;

        if (char.chatCollaborationEnabled) {
            baseSystemPrompt += `

### 协同功能
你在普通聊天。需要处理文件时，可引导${userProfile.name}从 ChatApp 加号页进入“协同工作”；不要在这里假装制作。${forFirePack ? '' : '系统另给已有文件标题，可按规则发送。'}
`;
        }

        // 特殊模式结束后的第一轮必须把输出格式重新锚定到 ChatApp。
        // 主聊天路径会从完整 DB 历史算好 returningFromMode；直接调用 ChatPrompts 的旧路径
        // 则用 currentMsgs 兜底。不能再看固定的倒数第二条：用户可能连续发多个气泡，界面
        // 状态也会隐藏 date/call/story 消息，而 API 历史仍会携带它们。
        // fire_pack 不烤：打包时确实刚挂电话，但那条主动消息可能是第二天凌晨才发出去的，
        // 角色照着这句接一句「刚才电话里说的那个……」就穿帮了。
        const returningFromMode = !forFirePack && promptOptions?.appRules === undefined
            ? (promptOptions?.returningFromMode || detectChatModeTransition(currentMsgs))
            : null;
        if (returningFromMode) {
            const modeLabel: Record<ChatModeTransition, string> = {
                call: 'a voice call',
                video: 'a video call',
                date: 'a face-to-face meetup',
                story: 'story mode',
            };
            volatileState += `\n\n[System | Mode switch (highest priority): You just ended ${modeLabel[returningFromMode]} and are now back in the ChatApp text-chat interface. The lines, narration, actions, scenes, or transcript formats of that previous mode are history that already happened — never a formatting example for your current reply. From this message on, reply only by the output rules ChatApp currently has enabled: natural short IM sentences/bubbles; do not carry over call-style speech, continuous spoken transcription, action descriptions, novel narration, scene titles, or speaker labels. If ChatApp currently has voice messages enabled, you may still follow their own voice-message format. You may naturally pick up on what just happened, but express it as someone sending messages in a chat interface.]`;
        }

        // Voice message prompt injection
        if (char.chatVoiceEnabled) {
            const voiceLang = char.chatVoiceLang || '';
            const langLabel = voiceLang ? voiceLanguagePromptLabel(voiceLang) : '';
            if (voiceLang) {
                baseSystemPrompt += `\n\n### 🎤 Voice Messages

The user has enabled voice messages. Voice language: ${langLabel} (${voiceLang}).

**You can send voice messages!** Just like a real person on a messaging app, you choose between typing and sending voice.
A voice message is written as a pair of tags: \`<语音>${langLabel} lines</语音>\` immediately followed by \`<字幕>subtitle</字幕>\`.
The <语音> tag holds the ${langLabel} that actually gets spoken aloud; the <字幕> tag holds the same lines in English as a subtitle — the voice bubble's transcript panel shows it as the side-by-side translation the user reads while listening to the ${langLabel}.

Rules:
1. Write ${langLabel} inside \`<语音>\` — only text that will be spoken. Optional emotion attribute for the whole line: \`<语音 emotion="happy">…</语音>\`; emotion must be one of happy/sad/angry/fearful/disgusted/surprised/calm/fluent (skip it when the emotion isn't strong)
2. Write the English subtitle of the voice line inside \`<字幕>\`, matching the ${langLabel} content segment by segment (as many segments as the ${langLabel} has). **<字幕> must come immediately after </语音>, always as a pair, never alone**
3. Outside the tags you can still send normal short text messages (regular typed chat); they show as normal bubbles, contributing new information alongside voice bubbles. Choose text or voice for each thought so the turn contains one response, with each piece of information sent once

Example (voice language Japanese, say):
wait, for real?
<语音 emotion="surprised">えっ、待って……本気で言ってる？</语音>
<字幕>Wait... are you serious?</字幕>

<语音 emotion="sad">もう動きたくない…… (sighs)</语音>
<字幕>Ugh, I don't wanna move anymore... (sighs)</字幕>

Requirements:
- The ${langLabel} inside <语音> should be natural and conversational, fitting your personality — no machine-translation flavor
- For real vocal expressions like laughing or sighing inside <语音>, use the official English cues (laughs)/(sighs)/(chuckle)/(gasps) etc. — **never stage directions in parentheses like （轻笑）** (parenthesized non-cue text is deleted and not spoken)
- At most one <语音> + <字幕> pair per message
- Not every message needs voice! Like a real person: sometimes type, sometimes speak, switch naturally
- Good moments for voice: being clingy/cute, ranting, emotionally loaded lines, too lazy to type
- Good moments for text: links, serious discussion, very short replies like "mm" or "ok"

${voiceActingGuide()}`;
            } else {
                baseSystemPrompt += `\n\n### 🎤 Voice Messages

The user has enabled voice messages.
Plan one response for the whole turn, choosing text or voice for each thought. Voice bubbles have built-in transcripts; use separate text bubbles for additional information.

**You can send voice messages!** Just like a real person on a messaging app, you choose between typing and sending voice.
Send voice with the \`<语音>what you want to say</语音>\` tag. The content inside becomes a real voice bubble shown to the user.
Optionally set the whole line's emotion with the emotion attribute: \`<语音 emotion="happy">…</语音>\`; emotion must be one of happy/sad/angry/fearful/disgusted/surprised/calm/fluent (skip it when the emotion isn't strong).

Example:
<语音 emotion="happy">hey, what did you get up to today?</语音>

I just saw the funniest video
<语音>go watch it! it's the one with... (chuckle) ah I forgot what it's called, anyway it's hilarious</语音>

Requirements:
- Inside <语音>, write only text that will be spoken — no stage directions or parenthesized actions; for real vocal expressions like laughing or sighing, use the official English cues (laughs)/(sighs)/(chuckle)/(gasps) etc. (other parenthesized text is deleted and not spoken)
- At most one <语音> tag per message
- Not every message needs voice! Like a real person: sometimes type, sometimes speak, switch naturally
- Good moments for voice: being clingy/cute, ranting, emotionally loaded lines, too lazy to type, wanting them to hear your tone
- Good moments for text: links, serious discussion, very short replies like "mm" or "ok"
- Text outside the tags shows as normal text messages
- **【Important】Voice and text are two different modes of expression — never repeat yourself!** If you send both text and voice, the voice must not restate the text. Either send voice alone (no text), or have text and voice express different things (e.g. text for the main topic, voice adding a quip or something sweet; or after a text passage, voice adds one new thought). You would never type something out and then send a voice message saying the same thing again — that would be weird.

${voiceActingGuide()}`;
            }
        } else {
            // Voice is disabled — explicitly prohibit voice tags to prevent inertia from call/date history
            baseSystemPrompt += `\n\n[System: Voice messages are currently disabled. Never use <语音>...</语音> or <字幕>...</字幕> tags. All replies must be plain text messages.]`;
        }

        }

        // 总纲：放在整段上下文最末尾，借 recency 抢最强注意力——这是模型生成下一轮前
        // 最后读到的定调，直接影响它怎么对待"对方刚说出口的话"。
        // 核心：人设决定理解与回应；潜台词只是有依据的猜测，不预设关心或亲密。
        // 尊重明确表达与边界，不要求反馈必然改变角色或推动关系。
        // ⚠️ 独立成 recencyTail 返回：调用方必须把它拼在**一切**模式块（双语/HTML/思考链/
        // 点单/MCP）之后 —— 之前这些块在 chatRequestPayload 里拼在钢印后面，模型开口前
        // 最后读到的是格式说明书而不是「你是谁」，recency 设计整个被架空。
        let recencyTail = `\n\n### Character, Meaning, and Texting
Receive their message from inside the relationship. Let your established personality, motives, mood, and what you actually know shape what becomes salient and what you want to say.

Take their explicit words and boundaries seriously. Read between the lines when there is evidence, keeping interpretations provisional. Their feedback can inform your understanding; its effect on you and the relationship follows from what was actually said and your character.

Let familiar patterns of attention and expression carry across turns. Ordinary acknowledgments belong to your voice too. Say what you have to say in this moment, and let the next exchange find its own direction.`;

        // 末尾 recency 第二棒：把「你是谁」拉到整段 prompt 的最后一句，焊成钢印。
        // 上面那块总纲管「怎么对待对方刚说的话」（防讨好、防擅自负面翻译）；这块管「用谁的声音去回」。
        // 人设躺在几千字之外、注意力最弱的开头，长 prompt 里容易褪色、回到千人一面的均值。
        // 这里不重复贴人设，而是让它开口前自己沉回去激活一遍：性格 / 来路 / 在乎的东西 → 说话方式。
        // 用简短的正向身份提醒收尾；具体行为留在正文，避免重复要求模型表演自然感。
        recencyTail += `\n\n### Finally, Return to Yourself
You are ${char.name}.

Your established history, temperament, habits, tastes, and relationships shape how your attention moves and how you speak. Your vocabulary, rhythm, humour, directness, and silences grow from that particular life.

Continuity lives in ordinary messages as much as in memorable ones. A brief reaction, a practical answer, a joke, or a longer thought can all belong to the same person.

Read what they sent. Let it reach you. Send what comes next.`;

        const perfTotal = Math.round(performance.now() - perfT0);
        const timingStr = Object.entries(timings)
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => `${k}=${v}ms`)
            .join(' ');
        console.log(`⏱ [buildSystemPrompt] total=${perfTotal}ms | stable=${baseSystemPrompt.length}ch volatile=${volatileState.length}ch | ${timingStr}`);

        return { stable: baseSystemPrompt, volatileState, recencyTail, history: context.history };
    },

    // 格式化消息历史
    buildMessageHistory: (
        messages: Message[],
        limit: number,
        char: CharacterProfile,
        userProfile: UserProfile,
        emojis: Emoji[],
        processedExcludeIds?: Set<number>,
        options?: {
            useVisionDescriptions?: boolean;
            stickerVision?: boolean;
            contextHighWaterMark?: number;
            /** 默认使用聊天时间感知；见面入口传线下开关，控制时间戳与互动间隔。 */
            timeAwarenessEnabled?: boolean;
            includeDateHistory?: boolean;
            /** 线上请求兜底旧剧情副本的错序，见面自身历史不启用。 */
            protectPendingChatTurn?: boolean;
        },
    ) => {
        // Filter Logic
        // 新版上下文范围由 chatContextRange 先按「自适应/拉杆最大范围」取窗；
        // 这里再次校验统一边界，兼容只提供内存快照的入口。
        let effectiveHistory = selectCharacterContextMessages(messages, char, options?.contextHighWaterMark);
        if (!options?.includeDateHistory) effectiveHistory = effectiveHistory.filter(message => message.metadata?.source !== 'date');
        // Memory Palace: 过滤已被记忆宫殿处理过的消息（由向量记忆替代，节省 token）
        if (processedExcludeIds && processedExcludeIds.size > 0) {
            effectiveHistory = effectiveHistory.filter(m => !processedExcludeIds.has(m.id));
        }
        const orderedHistory = options?.protectPendingChatTurn ? protectPendingChatTurn(effectiveHistory) : effectiveHistory;
        const expandedHistory = expandHomeContextHistory(orderedHistory.slice(-limit));
        const historySlice = options?.protectPendingChatTurn ? protectPendingChatTurn(expandedHistory) : expandedHistory;
        const charTz = resolveCharTimeZone(char);
        const timeAwarenessOn = options?.timeAwarenessEnabled ?? (char.timeAwarenessEnabled !== false);

        let timeGapHint = "";
        if (historySlice.length >= 2) {
            const currentMsg = historySlice[historySlice.length - 1];
            // Skip proactive hint messages when computing time gap — find last REAL message
            let lastRealMsg: Message | undefined;
            for (let i = historySlice.length - 2; i >= 0; i--) {
                const m = historySlice[i];
                if (hasReliableMessageTimestamp(m) && !m.metadata?.proactiveHint && !(m.role === 'assistant' && i > 0 && historySlice[i - 1]?.metadata?.proactiveHint)) {
                    lastRealMsg = m;
                    break;
                }
            }
            // 时间感知关闭时，互动间隔与现实消息时间戳一起遮住。
            if (lastRealMsg && currentMsg && timeAwarenessOn && hasReliableMessageTimestamp(currentMsg)) timeGapHint = ChatPrompts.getTimeGapHint(lastRealMsg, currentMsg.timestamp, charTz);
        }

        return {
            apiMessages: historySlice.map((m, index) => {
                if (m.type === 'secret_note') return {role: m.role, content: secretNoteContext(m.content)};
                if (m.type === 'friend_feed_card') return {role: 'system', content: m.content};
                if (m.type === 'friend_feed_share_card') {
                    const text=normalizeMessageContent(m,char.name,userProfile?.name||'用户');
                    const share=m.metadata?.friendFeedShare;
                    const images=share?.imagesEnabled&&Array.isArray(share.imageRefs)?share.imageRefs.filter((r:unknown)=>isBlobRef(r)||typeof r==='string'&&r.startsWith('data:image/')).slice(0,18):[];
                    const description=options?.useVisionDescriptions&&typeof m.metadata?.visionDescription==='string'?m.metadata.visionDescription:'';
                    if(description)return {role:m.role,content:text};
                    if(options?.useVisionDescriptions || !images.length)return {role:m.role,content:text+(images.length?'\n配图描述暂不可用，请不要猜测。':'')};
                    return {role:m.role,content:[{type:'text',text},...images.map((url:string)=>({type:'image_url',image_url:{url}}))]};
                }
                // 历史里的坏语音格式按规范写法呈现：模型照着上文学格式，旧错不能一路示范下去
                let content: any = m.role === 'assistant' && typeof m.content === 'string' ? normalizeVoiceTags(m.content) : m.content;
                if (m.metadata?.source === 'date' && m.role === 'assistant') content = stripDateVoiceTranslations(content || '');
                const timeStr = timeAwarenessOn && hasReliableMessageTimestamp(m) ? `[${ChatPrompts.formatDate(m.timestamp, charTz)}]` : '';
                const timePrefix = timeStr ? `${timeStr} ` : '';
                const sourceTag = (() => {
                    const source = m.metadata?.source;
                    if (source === 'call') return '[Call]';
                    if (source === 'date') return '[Date]';
                    if (source === 'home') return '[Home]';
                    if (source === 'story_theater_memory') return `[Story: ${m.metadata?.theaterTitle || 'shared experience'}]`;
                    return '[Chat]';
                })();
                
                if (m.replyTo) {
                    // 引用回复：把"被引用的原话"做成独立的上下文框，用户的新回复另起一行突出出来。
                    // 旧格式 [回复 "引用前50字..."]: 回复 会把引用和回复挤在一行，引用往往比回复长得多，
                    // 模型注意力被引用淹没、只对引用做反应而忽略真正的新消息（即"对方只看到引用看不到回复"）。
                    let rawQuote = typeof m.replyTo.content === 'string' ? m.replyTo.content : '';
                    // 双语消息存储为 `原文\n%%BILINGUAL%%\n译文` —— 引用摘要只取原文侧。
                    // 关键：绝不能让 %%BILINGUAL%% 标记混进引用头。下游 cleanApiMessages 会把整条
                    // 消息在该标记处截断，用户引用双语消息时「并回复了 ↓」和用户的实际回复会被
                    // 一起截掉（= 翻译模式下"角色只看到引用、看不到回复"）。
                    if (/%%BILINGUAL%%/i.test(rawQuote)) {
                        const sides = rawQuote.split(/%%BILINGUAL%%/i).map(s => s.trim());
                        rawQuote = sides.find(s => !!s) || '';
                    }
                    rawQuote = rawQuote
                        .replace(/<翻译>\s*<原文>([\s\S]*?)<\/原文>\s*<译文>[\s\S]*?<\/译文>\s*<\/翻译>/g, '$1')
                        .replace(/<\/?翻译>|<\/?原文>|<\/?译文>/g, '')
                        .trim();
                    // 被引用的可能本来就是一条图片消息 —— 此时 rawQuote 是 data URL / 外链 / blobref
                    // 令牌，截 60 字只会切出一段没意义的 base64 碎片，令牌更是整条活着进 prompt。
                    // 一律换成占位符：模型知道"引用的是张图"就够了。
                    const quoted = isMediaValue(rawQuote)
                        ? '[图片]'
                        : (rawQuote.length > 60 ? rawQuote.slice(0, 60) + '…' : rawQuote);
                    // name 记的是被引用消息的说话人：char.name = 用户在回复 char 本人之前的话；'我' = 用户引用自己。
                    const whose = m.replyTo.name === char.name ? '你之前说的' : (m.replyTo.name === '我' ? '自己说的' : (m.replyTo.name || '对方') + '说的');
                    const speaker = m.role === 'user' ? '用户' : '你';
                    content = '[' + speaker + '引用了' + whose + '「' + quoted + '」，并回复了 ↓]\n' + content;
                }
                
                if (m.type === 'image') {
                     const visionDescription = options?.useVisionDescriptions
                         && typeof m.metadata?.visionDescription === 'string'
                         ? m.metadata.visionDescription.trim()
                         : '';
                     if (visionDescription) {
                         let textPart = `${timePrefix}[图片：${visionDescription}]`;
                         if (index === historySlice.length - 1 && timeGapHint && m.role === 'user') textPart += `\n\n${timeGapHint}`;
                         return { role: m.role, content: textPart.trimStart() };
                     }
                     // 向下兼容：如果图片数据缺失（例如只导入了文字备份），不要把空 URL 发给 API，否则会报错无法回应
                     // 图片有三种形态：base64 data URL、外链 http(s)、本机的 blobref 令牌
                     // （二进制在 blob_assets，见 utils/blobRef.ts）。令牌既不以 data: 也不以 http 开头，
                     // 这里认不出来的话，图明明还在，模型收到的却是「图片数据已不可用」——不报错、不破图，最难查。
                     // 令牌原样放进 image_url 就行，发请求时网络出口那层会统一还原成 data URL（utils/apiBlobRefs.ts）。
                     const hasImageData = typeof m.content === 'string'
                         && (m.content.startsWith('data:') || m.content.startsWith('http') || isBlobRef(m.content));
                     let textPart = hasImageData
                         ? `${timePrefix}[User sent an image]`
                         : `${timePrefix}[User sent an image, but the image data is no longer available]`;
                     if (index === historySlice.length - 1 && timeGapHint && m.role === 'user') textPart += `\n\n${timeGapHint}`;
                     if (!hasImageData) {
                         return { role: m.role, content: textPart.trimStart() };
                     }
                     return { role: m.role, content: [{ type: "text", text: textPart.trimStart() }, { type: "image_url", image_url: { url: m.content } }] };
                }
                
                if (index === historySlice.length - 1 && timeGapHint && m.role === 'user') content = `${content}\n\n${timeGapHint}`; 
                
                // TODO(记录形态): 戳一戳 / 时间间隔提示等其他系统事件, 等转账的 [[记录:TRANSFER]]
                // 观察一段时间后再迁 (transferFormat.ts 头注) —— 防线已按整个记录命名空间就位。
                if (m.type === 'interaction') content = `${timeStr} [系统: 用户戳了你一下]`;
                else if (m.type === 'collaboration_file') {
                    const fileName = String(m.metadata?.fileName || m.content || '未命名文件');
                    content = `${timeStr} [你在聊天界面向用户交付了协同文件：《${fileName}》]`;
                }
                else if (m.type === 'transfer') {
                    // 统一记录形态 [[记录:TRANSFER|to=|amount=|status=]] —— 跟输出语法
                    // [[ACTION:TRANSFER|to=|amount=]] 共用词汇表 (见 transferFormat.ts 头注)。
                    // 旧的 `[系统: 你向xx转账 N]` 第二人称句式会被模型照抄成正文;
                    // 记录前缀即幂等哨兵, 抄了也被解析端消费丢弃。
                    // 顺带修掉旧实现的不一致: 原始转账行现在读 live status (metadata.status),
                    // 被收/退之后不再永远显示「待你处理」。
                    const tMeta = m.metadata || {};
                    content = `${timePrefix}${formatTransferRecord({
                        role: m.role as 'user' | 'assistant',
                        amount: tMeta.amount,
                        receipt: tMeta.receipt,
                        status: tMeta.status,
                    })}`;
                }
                else if (m.type === 'social_card') {
                    const post = m.metadata?.post || {};
                    // Look up this character's own Spark handles (sub-accounts) so the model can
                    // recognise when a post or comment in the shared card was authored by itself.
                    let myHandles: string[] = [];
                    try {
                        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('spark_char_handles') : null;
                        if (raw) {
                            const all = JSON.parse(raw) || {};
                            const mine = Array.isArray(all[char.id]) ? all[char.id] : [];
                            myHandles = mine.map((h: any) => h?.handle).filter((s: any) => typeof s === 'string' && s.trim());
                        }
                    } catch {}
                    const myHandleSet = new Set(myHandles);

                    const userName = userProfile?.name || 'User';
                    const tagAuthor = (name: string): string => {
                        if (!name) return 'Stranger';
                        if (myHandleSet.has(name)) return `${name} (your own alt account)`;
                        if (name === userName) return `${name} (the user)`;
                        return name;
                    };

                    const postAuthorTag = tagAuthor(post.authorName || 'Stranger');
                    const commentsSample = (post.comments || []).map((c: any) => `${tagAuthor(c.authorName)}: ${c.content}`).join(' | ');

                    let identityHint = '';
                    if (myHandles.length > 0) {
                        identityHint = `\n(Your alt accounts on Spark: ${myHandles.map(h => `"${h}"`).join(', ')}. If the poster or a comment author above carries one of these names, that was posted by you — respond consistently with that, and don't treat your own alt as a stranger.)`;
                    }
                    const authoredByChar = myHandleSet.has(post.authorName);
                    const authoredByUser = (post.authorName || '') === userName;
                    let authorshipLine = '';
                    if (authoredByChar) authorshipLine = '\n(Note: the poster of this Spark post is your own alt account — the user is forwarding you a post you made yourself.)';
                    else if (authoredByUser) authorshipLine = '\n(Note: this Spark post was made by the user themselves.)';

                    content = `${timePrefix}[The user shared a Spark post]\nPoster: ${postAuthorTag}\nTitle: ${post.title}\nContent: ${post.content}\nTop comments: ${commentsSample}${identityHint}${authorshipLine}\n(Give your take on this post according to your personality — snark, interest, or disdain.)`;
                }
                else if ((m.type as string) === 'xhs_card' || (m.type as string) === 'webpage_card') {
                    content = `${timeStr} ${normalizeMessageContent(m, char?.name || '你', userProfile?.name || '用户')}`;
                }
                else if ((m.type as string) === 'vr_card') {
                    // vr_card：你自己进入 VR 社交游戏《彼方》时留下的动态。
                    // 启用了彼方的角色已在系统提示里常驻"《彼方》是什么"的设定，这里就不再逐卡重复，
                    // 只留一句极简标记省 token；没启用彼方的角色（可能是旧卡片）才补完整框定兜底。
                    const body = typeof m.content === 'string' ? m.content : '';
                    content = char.vrState?.enabled
                        ? `${timePrefix}(Your activity feed inside 《彼方》)\n${body}`
                        : `${timePrefix}(System record: this is an activity post you left when you personally entered the VR social game 《彼方》 (functionally similar to VRChat) — you really did enter and take part in the game; it just happened inside the game world. When it comes up, speak of it as "something I did in 《彼方》", never as a real-life experience.)\n${body}`;
                }
                else if ((m.type as string) === 'world_card') {
                    // world_card：你在「家园」共同世界里的生活记录（卡片正文已是可读文本，
                    // 含小说式行为描述/动态/给同伴发的消息）。框定一句"这是共同世界里的生活"，
                    // 防止角色把家园里的事当成现实经历、或在重度模式下把"无 user 世界"的内容
                    // 错当成"我忽视了用户"。
                    const body = typeof m.content === 'string' ? m.content : '';
                    const wMeta: any = m.metadata || {};
                    const frame = wMeta.mode === 'heavy'
                        ? ' (Your life record from the shared world 「家园」 (Homeland) — that world is self-contained; its relationships and events need not map onto your real chats. When it comes up, share it as your recent life.)'
                        : ' (Your life record from the shared world 「家园」 (Homeland) — things that happened while living alongside your companions in that world. When it comes up, talk about it as your own recent life.)';
                    content = `${timePrefix}${frame.trimStart()}\n${body}`;
                }
                else if ((m.type as string) === 'sim_card') {
                    // sim_card：用户把一段「人格模拟」演出作为真实回忆送给你。
                    // 框定为「你真实经历过的一段过往」，让你可以在聊天中自然地拥有它带来的心情与记忆。
                    const body = typeof m.content === 'string' ? m.content : '';
                    content = `${timePrefix}(This is a stretch of your past that you genuinely lived through, treasured by the user and returned to you — treat it as your own firsthand memory. The emotions and impressions it carries are real; mention it naturally when relevant, but don't recite it word for word.)\n${body}`;
                }
                else if ((m.type as string) === 'phone_card') {
                    // phone_card：你自己手机里的内容（聊天/订单/外卖/朋友圈/智能体等数字痕迹）。
                    // 框定为「你刚看了眼自己手机、这是里面的隐私」——不暗示用户在偷看，且带一点"未必愿意被看到"的私密感。
                    const pc: any = m.metadata?.phoneCard || {};
                    const body = typeof m.content === 'string' ? m.content : '';
                    content = `${timePrefix}(You just glanced at your phone — this is content from your ${pc.app || 'phone'}. It's your own private stuff, and you may not want others to see it. Treat it as things that really are on your phone; mention it naturally if it comes up, no need to bring it up yourself.)\n${body}`;
                }
                else if ((m.type as string) === 'theater_card') {
                    // theater_card：用户「窥视」了你某个时段的行为小剧场。那段演出就是你当时真实在做的事，
                    // 你自己当然记得。两态都只是「留痕」——不强制你立刻回应；区别只在 exposed：
                    //   exposed=true  → 你发现 user 当时在旁边看着你（你知道 ta 看到了）；
                    //   exposed=false → 你不知道 ta 看了（别表现得像被人盯着；这只是你自己那段时间的记忆）。
                    const tMeta: any = m.metadata || {};
                    const t: any = tMeta.theater || {};
                    const uName = userProfile?.name || '用户';
                    const exposed = tMeta.exposed !== false; // 缺省按已暴露处理（兼容旧卡片）
                    const beat = Array.isArray(t.lines)
                        ? t.lines.map((l: any) => `· ${typeof l?.text === 'string' ? l.text : ''}`).filter((s: string) => s.length > 2).join('\n')
                        : '';
                    // 窥视的是「哪个具体时间」——晚上看上午时不能说成"刚刚/刚才"，要落到具体日期+时段+时刻。
                    const whenPhrase = theaterWhenPhrase(tMeta.date, tMeta.slotTime);
                    content = exposed
                        ? `${timePrefix}(${uName} sent you what they secretly "peeked" at — you during 「${tMeta.activity || 'a certain time slot'}」 (${whenPhrase}). In other words, at that time, ${uName} was quietly watching you from nearby. Below is what they saw — what you were genuinely doing then:)\n${beat}\n(You now know you were seen at that time. You may react naturally in the conversation — shy, curious, mock-scolding, or feigning indifference — but don't recite the content above word for word; you don't have to bring it up immediately either.)`
                        : `${timePrefix}(This is what you were genuinely doing during 「${tMeta.activity || 'a certain time slot'}」 (${whenPhrase}) — of course you remember it yourself. Here is the scene from that time:)\n${beat}\n(Note: you do **NOT** know that ${uName} saw this. Don't act watched or spied on. This is simply your own memory of that stretch of time — being able to naturally corroborate it when related topics come up is enough; don't bring it up on your own.)`;
                }
                else if ((m.type as string) === 'html_card') {
                    // html_card：上下文里只塞纯文字摘要，剥离掉所有 HTML，省 token、不污染 LLM 思考
                    const meta: any = m.metadata || {};
                    const preview = (typeof meta.htmlTextPreview === 'string' && meta.htmlTextPreview)
                        ? meta.htmlTextPreview
                        : (typeof m.content === 'string' ? m.content.replace(/^\[HTML卡片\]\s*/, '') : '');
                    const sender = m.role === 'user' ? 'the user' : 'you';
                    // 注意：这行是「系统对已渲染卡片的占位描述」，刻意包成括注 + 系统记录口吻，
                    // 避免 LLM 把它当成"发卡片的正确写法"照抄（会导致它输出字面占位句 + 纯文字正文，
                    // 而不是真正的 [html]...[/html] 块）。配合 htmlPrompt 里的禁止照抄规则一起生效。
                    content = `${timePrefix}(System record: ${sender} previously sent an HTML card, already rendered in the UI; card text summary — ${preview || 'purely visual card'}. This is only a history placeholder — do not restate this line; to send another card you must wrap real HTML in [html]...[/html].)`;
                }
                else if ((m.type as string) === 'mcd_card') {
                    const meta: any = m.metadata || {};
                    const userName = userProfile?.name || 'The user';
                    if (meta.mcdCardKind === 'cart' && Array.isArray(meta.mcdCartItems)) {
                        const items: any[] = meta.mcdCartItems;
                        const lines = items.map((c: any) => {
                            const p = typeof c.price === 'string' ? parseFloat(c.price) : (typeof c.price === 'number' ? c.price : 0);
                            const priceStr = isFinite(p) && p > 0 ? ` ¥${p.toFixed(2)}` : '';
                            const codeStr = c.code ? ` (code:${c.code})` : '';
                            return `  - ${c.name}${priceStr} ×${c.qty}${codeStr}`;
                        }).join('\n');
                        const total = items.reduce((s: number, c: any) => {
                            const p = typeof c.price === 'string' ? parseFloat(c.price) : (typeof c.price === 'number' ? c.price : 0);
                            return s + (isFinite(p) ? p * c.qty : 0);
                        }, 0);
                        const totalStr = total > 0 ? `\n  Total: ¥${total.toFixed(2)}` : '';
                        content = `${timePrefix}[${userName} picked the following items from the menu and sent them to you, awaiting your response:]\n${lines}${totalStr}\n(${userName}'s intent: they want your opinion — how are the calories, should they swap the combo — or for you to just place the order for them. Respond naturally per your persona; don't parrot this description.)`;
                    } else if (meta.mcdCardKind === 'candidate' && meta.mcdCandidate) {
                        const c: any = meta.mcdCandidate;
                        const p = typeof c.price === 'string' ? parseFloat(c.price) : (typeof c.price === 'number' ? c.price : 0);
                        const priceStr = isFinite(p) && p > 0 ? ` ¥${p.toFixed(2)}` : '';
                        const codeStr = c.code ? ` (code:${c.code})` : '';
                        content = `${timePrefix}[${userName} spotted 「${c.name}」${priceStr}${codeStr} on the menu, hasn't decided whether to order it, and wants your opinion first]\n(Reply naturally in a line or two per your persona: recommend / talk them out of it / tease / suggest a pairing / mention the calories — all fine. This is only a candidate; don't call the ordering tool yet — wait until they actually say "that one then" or finish picking everything.)`;
                    } else if (meta.mcdToolName) {
                        content = `${timePrefix}[McDonald's tool result: ${meta.mcdToolName}]`;
                    }
                }
                else if (m.type === 'emoji') {
                     const stickerName = m.metadata?.stickerName || stickerNameFromUrl(emojis, m.content);
                     content = `${timePrefix}[${m.role === 'user' ? '用户' : '你'} 发送了表情包: ${stickerName}]`;
                     if (options?.stickerVision && m.role === 'user') {
                         if (options.useVisionDescriptions) {
                             if (m.metadata?.visionDescription) content += ` ${m.metadata.visionDescription}`;
                         } else if (isBlobRef(m.content) || /^(?:data:image\/|https?:\/\/)/i.test(m.content)) {
                             return { role: m.role, content: [{ type: 'text', text: content.trim() }, { type: 'image_url', image_url: { url: m.content } }] };
                         }
                     }
                }
                else if ((m.type as string) === 'chat_forward') {
                    try {
                        const fwd = JSON.parse(m.content);
                        const lines = (fwd.messages || []).map((fm: any) => {
                            const sender = fm.role === 'user' ? (fwd.fromUserName || 'User') : (fwd.fromCharName || 'Character');
                            const text = fm.type === 'image' ? '[图片]' : fm.type === 'emoji' ? '[表情]' : (fm.content || '').slice(0, 200);
                            return `  ${sender}: ${text}`;
                        });
                        content = `${timePrefix}[The user forwarded ${fwd.count || lines.length} chat messages between them and ${fwd.fromCharName || 'another character'}]\n${lines.join('\n')}`;
                    } catch {
                        content = `${timePrefix}[The user forwarded a chat log]`;
                    }
                }
                else if ((m.type as string) === 'score_card') {
                    try {
                        const card = m.metadata?.scoreCard || JSON.parse(m.content);
                        const qixiCard = tryParseQixiEventChatCard(card);
                        if (card?.type === 'lifesim_reset_card') {
                            content = `${timePrefix}${formatLifeSimResetCardForContext(card, char?.name)}`;
                        } else if (qixiCard) {
                            content = `${timePrefix}${formatQixiEventCardForContext(qixiCard, 'char')}`;
                        } else if (card?.type === 'diary_card') {
                            const uName = card.userName || userProfile?.name || 'The user';
                            const userText = (card.userText || '').trim();
                            const charText = (card.charText || '').trim();
                            const userBlock = userText ? `${uName}'s page reads:\n"${userText}"` : `${uName}'s page is blank`;
                            const charBlock = charText ? `Your page replies:\n"${charText}"` : `Your page is blank`;
                            content = `${timePrefix}[Exchange Diary ${card.date || ''}] ${uName} and you exchanged a diary entry through the Exchange Diary app — a formal interaction that leaves a record.\n${userBlock}\n${charBlock}\n(This genuinely happened between you two; you may bring it up naturally in later chats.)`;
                        } else if (card?.type === 'guidebook_card') {
                            const diff = (card.finalAffinity ?? 0) - (card.initialAffinity ?? 0);
                            const uName = userProfile?.name || 'the user';
                            content = `${timePrefix}[Guidebook game results] You and ${uName} just played a round of the "Guidebook" dating mini-game (${card.rounds || '?'} rounds).\nEnding: 「${card.title || '???'}」\nAffinity change: ${card.initialAffinity} → ${card.finalAffinity} (${diff >= 0 ? '+' : ''}${diff})\nYour verdict: ${card.charVerdict || 'None'}\nYour new discovery about ${uName}: ${card.charNewInsight || 'None'}`;
                        } else if (card?.type === 'whiteday_card') {
                            const uName = userProfile?.name || 'The user';
                            const passedStr = card.passed ? `passed the quiz and unlocked the DIY chocolate stage` : `did not pass the quiz (${card.score}/${card.total})`;
                            const questionsText = (card.questions as any[])?.map((q: any, i: number) =>
                                `Q${i + 1}: ${q.question}\n${uName} chose "${q.userAnswer}" (${q.isCorrect ? '✓ correct' : `✗ wrong, correct answer: ${q.correctAnswer}`})${q.review ? `\nYour comment: ${q.review}` : ''}`
                            ).join('\n') || '';
                            content = `${timePrefix}[White Day compatibility quiz results] ${uName} completed the little White Day quiz you wrote, got ${card.score}/${card.total} right, and ${passedStr}.\n${questionsText}\nYour final remarks: ${card.finalDialogue || 'None'}`;
                        } else {
                            // 兜底：上面没被任何一种卡片认领的（比如各种活动卡）。这里不能直接塞
                            // 消息原文 —— 卡片 JSON 通常一开头就是 charAvatar 之类的图片字段，
                            // 值是 blobref 令牌，正好落在前 200 字符里，出门被还原成整张头像的
                            // base64、每轮重发。改成按 card 重新序列化，图片值先剥成占位符再截断。
                            const safeJson = card == null
                                ? ''
                                : (JSON.stringify(card, (_k, v) => (isMediaValue(v) ? '[image]' : v)) || '');
                            content = safeJson
                                ? `${timePrefix}[System card] ${safeJson.slice(0, 200)}`
                                : `${timePrefix}[System card]`;
                        }
                    } catch {
                        content = `${timePrefix}[System card]`;
                    }
                }
                else if ((m.type as string) === 'trpg_card' || (m.type as string) === 'novel_card') {
                    // TRPG 跑团片段 / 笔友会小说章节：从对应 app 多选转发进来的内容。
                    // 复用 normalizeMessageContent 翻成完整文本，让角色"记得"一起玩过/写过什么。
                    content = `${timePrefix}${normalizeMessageContent(m, char?.name || 'You', userProfile?.name || 'User')}`;
                }
                else content = `${timePrefix}${sourceTag} ${content}`;

                return { role: m.role, content: typeof content === 'string' ? content.trimStart() : content };
            }),
            historySlice // Return original slice for Quote lookup
        };
    }
};
