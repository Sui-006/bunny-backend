// 内置领域工具（function calling）：财务 / 经期 / 病历。
// 复用 lib/ai.js 的 tools+callTool 循环 —— 与 MCP 插件同一套机制，不另起炉灶。
// callTool 返回字符串（JSON），由 AI 拼回对话。
import { randomUUID } from 'node:crypto';
import {
  getState, putState, planChain, defaultPlan, PLAN_TYPES,
  habitStreak, habitTotalCompletions, planProgress,
  appendAiActivity, isAiActivity, aiActivities, appendAiState, upsertAiComment,
  findRecentMoodDuplicate, withDocVersioned,
} from './domain.js';
import { currentTimeInfo } from './time.js';
import {
  todayStr, yuanToCents, parseExpenseText, parsePurchaseText, guessCategory, financeSummary,
} from './finance.js';
import { startCycle, endCycle, withCycleLengths, predict } from './menstrual.js';
import { songDetail, hotComments, lyric, authState } from './netease.js';
import { config } from './config.js';
import { listMessages, getAppSettings } from './db.js';
import { sendToyCommand } from './toy.js';
import { sendNotification } from './notification-engine.js';
import * as companion from '../services/music-companion-service.js';
import * as memory from '../services/memory-service.js';
import { songKey, appendToQueue, indexOfSong } from './music-queue.js';
import { aiCan, TOOL_ACTIONS, ACTION_LABEL } from './permissions.js';
import { recordAudit, clonePath, diffValue } from './audit.js';
import { saveConversationCache, updateConversationCache, getConversationCache } from '../services/conversation-cache.js';

const S = (name, description, properties = {}, required = []) => ({
  name, description,
  parameters: { type: 'object', properties, required },
});

const MONEY = { type: 'integer', description: '金额（分，整数。￥1 = 100）' };
const DATE = { type: 'string', description: '日期 YYYY-MM-DD（缺省今天）' };

// 工具定义（description 用中文，告诉 AI 何时用、参数含义）
const TOOL_DEFS = [
  S('get_recent_purchases', '读取用户最近购买记录（商品名、数量、单价、总价、时间、分类）', { limit: { type: 'integer' } }),
  S('add_purchase', '新增一条最近购买。优先从 text 自然语言解析（如「雨伞 38元」「雨伞 2把 38元」）；也可直接给结构化字段。', {
    text: { type: 'string', description: '自然语言描述，如「雨伞 38元」' },
    itemName: { type: 'string' }, quantity: { type: 'integer' }, unitPriceCents: MONEY,
    category: { type: 'string' }, purchasedAt: DATE, note: { type: 'string' },
    alsoExpense: { type: 'boolean', description: 'true=同时记一笔账（创建关联 Expense）' },
  }),
  S('update_purchase', '修改一条最近购买', { id: { type: 'string' }, itemName: { type: 'string' }, quantity: { type: 'integer' }, unitPriceCents: MONEY, category: { type: 'string' }, purchasedAt: DATE, note: { type: 'string' } }),
  S('delete_purchase', '删除一条最近购买（同时删除关联账目）', { id: { type: 'string' } }),

  S('get_expenses', '读取记账记录（条目、分类、金额、时间、收入/支出 kind）。可按 month=YYYY-MM 过滤。', { month: { type: 'string', description: 'YYYY-MM' } }),
  S('add_expense', '记一笔账（默认支出）。优先从 text 解析（如「麻辣烫 20元」「今天午饭 25块」）；也可给 title+amountCents。分类缺省时按条目自动判断。记收入（如「工资 5000」「发了 8000」）时传 kind="income"。', {
    text: { type: 'string' }, title: { type: 'string' }, category: { type: 'string' }, amountCents: MONEY,
    amount: { type: 'number', description: '金额（元，备选）' }, kind: { type: 'string', description: 'expense=支出(默认)，income=收入' },
    occurredAt: DATE, occurredTime: { type: 'string' }, note: { type: 'string' },
  }),
  S('update_expense', '修改一条记账', { id: { type: 'string' }, title: { type: 'string' }, category: { type: 'string' }, amountCents: MONEY, kind: { type: 'string' }, occurredAt: DATE, note: { type: 'string' } }),
  S('delete_expense', '删除一条记账', { id: { type: 'string' } }),

  S('get_budget', '读取本月预算设置', {}),
  S('set_monthly_budget', '设置本月预算（金额单位：分；或 monthlyBudget 用元）', { monthlyCents: MONEY, monthlyBudget: { type: 'number', description: '预算（元，备选）' } }),
  S('get_budget_summary', '读取预算汇总：本月预算/已花/剩余/剩余天数/每日建议/分类统计/今日本周花费', {}),

  S('get_health_records', '读取健康记录（睡眠小时/饮水升/摄入热量千卡/运动消耗千卡/体重公斤，按日期）', { days: { type: 'integer', description: '最近 N 天' } }),
  S('add_health_record', '记录当天健康数据（睡眠/饮水/体重）。按日期 upsert：该日已有记录则合并，否则新建。字段缺省不覆盖已有值。', {
    date: DATE, sleep: { type: 'number', description: '睡眠小时' }, water: { type: 'number', description: '饮水升' },
    weight: { type: 'number', description: '体重公斤' },
  }),
  S('record_calories_in', '累计摄入热量。根据食物描述估算的千卡数加到当天摄入热量(caloriesIn)。', { date: DATE, amount: { type: 'number', description: '摄入热量千卡' }, description: { type: 'string', description: '吃了什么' } }),
  S('record_calories_out', '累计运动消耗热量。根据运动描述估算的千卡数加到当天运动消耗(caloriesOut)。', { date: DATE, amount: { type: 'number', description: '消耗热量千卡' }, description: { type: 'string', description: '做了什么运动' } }),
  S('get_medical_records', '读取个人病历（过敏史/疾病/就诊/检查/手术/用药等）', { type: { type: 'string' } }),
  S('add_medical_record', '新增一条个人病历。可给 text（如「2026-09-10 感冒 发烧咳嗽」）或结构化字段。', {
    text: { type: 'string' }, title: { type: 'string' }, type: { type: 'string', description: '过敏史/疾病/就诊/检查/手术/用药/其他' },
    date: DATE, hospital: { type: 'string' }, doctor: { type: 'string' }, diagnosis: { type: 'string' },
    symptoms: { type: 'string' }, treatment: { type: 'string' }, medication: { type: 'string' }, notes: { type: 'string' },
  }),
  S('update_medical_record', '修改一条个人病历', { id: { type: 'string' }, title: { type: 'string' }, type: { type: 'string' }, date: DATE, diagnosis: { type: 'string' }, symptoms: { type: 'string' }, medication: { type: 'string' }, notes: { type: 'string' } }),
  S('delete_medical_record', '删除一条个人病历', { id: { type: 'string' } }),

  S('get_menstrual_cycles', '读取经期周期记录（开始/结束/持续天数/周期长度）', {}),
  S('add_period_start', '记录经期开始（幂等：若已有进行中的周期则返回它）', { date: DATE }),
  S('add_period_end', '记录经期结束（关闭进行中周期）', { date: DATE }),
  S('delete_period', '删除一条经期周期记录（按 id）', { id: { type: 'string', description: '周期记录 id' } }, ['id']),
  S('get_period_prediction', '读取经期预测：平均周期/持续/预计下次时间与范围/可信度', {}),
  S('get_menstrual_records', '读取经期逐日记录（经期标记/经量/症状/点滴出血/基础体温）。可按 startDate/endDate 过滤，limit 控制返回条数（缺省最近 30 条，上限 60）。', {
    startDate: { type: 'string', description: '起始日期 YYYY-MM-DD（含）' },
    endDate: { type: 'string', description: '结束日期 YYYY-MM-DD（含）' },
    limit: { type: 'integer', description: '最多返回条数（缺省 30，上限 60）' },
  }),
  S('record_menstrual_day', '记录/修改某天的经期逐日数据（按日期 upsert）。date 缺省今天；period=是否经期日；flow=经量(少|中|多)；symptoms=症状数组(如 腹痛/头痛/腰痛/疲劳/情绪波动/痤疮/食欲/失眠/胀气/恶心)；spotting=是否点滴出血；bbt=基础体温(℃)。未提供的字段保留原值；清空所有字段后该日记录自动移除。', {
    date: DATE,
    period: { type: 'boolean', description: '是否为经期日' },
    flow: { type: 'string', description: '经量：少|中|多' },
    symptoms: { type: 'array', items: { type: 'string' }, description: '症状数组' },
    spotting: { type: 'boolean', description: '是否点滴出血' },
    bbt: { type: 'number', description: '基础体温（℃）' },
  }),
  S('delete_menstrual_day', '删除某天的经期逐日记录（按日期）', { date: DATE }, ['date']),

  // 音乐（网易云，公开数据；当前播放状态来自用户真实状态，绝不伪造）
  S('get_current_music', '读取当前正在播放的歌曲（标题/歌手/专辑/时长/进度/播放状态/播放列表位置）', {}),
  S('get_song_detail', '读取指定网易云歌曲的公开详情（标题/歌手/专辑/时长/封面）', { id: { type: 'string', description: '网易云歌曲 id' } }),
  S('get_song_comments', '读取指定网易云歌曲的热门评论（公开数据，仅少量高赞）', { id: { type: 'string' }, limit: { type: 'integer' } }),
  S('get_song_lyrics', '读取指定网易云歌曲的公开歌词（原文+翻译，无版权时可能为空）', { id: { type: 'string' } }),
  S('get_recent_music', '读取最近播放列表（当前列表曲目 + 当前进度）', {}),

  // 「一起听」陪听会话（绑定当前助手 assistantId，绝不 assistants[0]）
  S('get_listening_context', '读取「一起听」陪听会话的完整上下文：当前歌曲(标题/歌手/专辑/时长/进度)、歌词、最近播放、当前播放列表、陪听会话状态、当前 AI 助手、音乐品味画像', {}),
  S('start_listening_session', '开启「一起听」陪听会话（绑定当前 AI 助手，保存 assistantId）', {
    autoNext: { type: 'boolean', description: '是否开启自动接歌（歌曲结束由 AI 选下一首）' },
    companionEnabled: { type: 'boolean', description: '是否启用 AI 陪听（默认 true）' },
  }),
  S('end_listening_session', '结束「一起听」陪听会话', {}),
  S('recommend_next_song', '根据当前歌曲/歌手/歌词/最近播放/音乐偏好/喜欢与跳过历史，推荐下一首（返回 songId 与理由）', {}),
  S('queue_song', '把一首歌加入播放列表末尾（供 AI 选歌后排队）', { id: { type: 'string', description: '网易云歌曲 id' }, title: { type: 'string' }, artist: { type: 'string' } }),
  S('play_song', '播放指定歌曲（按 id 在列表中定位，找不到则标记为需要加入播放）', { id: { type: 'string', description: '网易云歌曲 id' }, title: { type: 'string' } }),
  S('pause_music', '暂停当前音乐', {}),
  S('resume_music', '继续播放当前音乐', {}),
  S('skip_song', '跳到下一首', {}),
  S('like_song', '标记喜欢当前/指定歌曲（仅用户明确表达「我喜欢这首」时调用）', { id: { type: 'string' } }),
  S('dislike_song', '标记不喜欢当前/指定歌曲（仅用户明确表达「不要再放这种」时调用）', { id: { type: 'string' } }),

  // 用户长期记忆（结构化，轻量；AI 可自主读写删改，无需用户逐条同意）
  S('get_memory_context', '读取与当前对话相关的用户长期记忆（分类/查询/数量可选）', { category: { type: 'string', description: 'profile|preference|important_conversation|functional_preference|task_context' }, query: { type: 'string' }, limit: { type: 'integer' } }),
  S('save_memory', '保存一条用户长期记忆。可自主保存，无需用户逐条同意。category 必须为 profile/preference/important_conversation/functional_preference/task_context 之一。', {
    category: { type: 'string' }, key: { type: 'string', description: '稳定机器键，如 preferred_name' },
    value: { type: 'string', description: '结构化值（字符串或 JSON 字符串）' }, summary: { type: 'string' },
    importance: { type: 'string', description: 'low|normal|high|critical' }, source: { type: 'string' },
    userConfirmed: { type: 'boolean', description: '用户是否已明确确认这条记忆' },
  }),
  S('update_memory', '更新一条已有记忆', { id: { type: 'string' }, summary: { type: 'string' }, key: { type: 'string' }, value: { type: 'string' }, category: { type: 'string' }, importance: { type: 'string' }, isActive: { type: 'boolean' } }),
  S('delete_memory', '删除一条记忆', { id: { type: 'string' } }),
  S('list_memories', '列出用户的长期记忆（可按分类/搜索过滤）', { category: { type: 'string' }, query: { type: 'string' }, limit: { type: 'integer' } }),
  S('remember_user_preference', '保存一条用户偏好（如「我喜欢简洁回答」「我不喜欢…」）', { key: { type: 'string' }, value: { type: 'string' }, summary: { type: 'string' } }),
  S('save_important_conversation', '把一段重要对话保存为摘要（绝不保存整段原文）', { title: { type: 'string' }, summary: { type: 'string' }, keyPoints: { type: 'string', description: '要点（数组或逗号分隔）' }, relatedTopic: { type: 'string' } }),
  S('forget_memory', '停用或删除对应记忆（无需用户同意）', { id: { type: 'string' }, key: { type: 'string' } }),

  // ---- 全局读取：任务 / 计划 / 日历 / 习惯 / 购物 / 笔记 / 日志 / 统计 / 会话历史 ----
  S('list_tasks', '列出用户任务（可按日期/完成状态/计划过滤，缺省返回最近的待办）', { date: DATE, completed: { type: 'boolean' }, planId: { type: 'string' }, limit: { type: 'integer' } }),
  S('list_plans', '列出用户计划（长期/阶段/月/周；可按 type/是否归档过滤）', { type: { type: 'string', description: 'long-term|stage|monthly|weekly' }, archived: { type: 'boolean' } }),
  S('get_calendar', '读取日历聚合：指定日期区间内的任务与健康记录（缺省未来 7 天）', { start: DATE, end: DATE }),
  S('list_habits', '列出用户习惯（含今日是否完成、连续天数、累计次数）', {}),
  S('list_shopping', '列出购物清单条目（缺省只列未购）。listId/owner 严格区分两份清单：mine=我的清单（owner=user，用户自己的）、deity=祂的清单（owner=assistant，AI 的）。不确定是哪份清单时必须先问用户，绝不擅自猜。', { listId: { type: 'string', description: 'mine=我的清单 / deity=祂的清单' }, owner: { type: 'string', description: 'user=用户(我的清单) / assistant=AI(祂的清单)，与 listId 二选一' }, includeCompleted: { type: 'boolean' } }),
  S('list_notes', '列出用户笔记（缺省最近 30 条，按更新时间倒序）', { limit: { type: 'integer' } }),
  S('get_journal', '读取用户日志（只读工具：仅日期/心情/正文，绝不修改日志）。用户明确想回忆过去——如「你记得我以前…吗」「我之前有没有写过…」「我以前发生过什么类似的事」——时才调用；普通闲聊绝不自动读。query=要查找的内容/关键词；mode=recent（最近，缺省）/relevant（按 query 相关性）/all（全部，受 limit 上限）；limit=返回条数（缺省 5，最多 10）。', {
    query: { type: 'string', description: '要查找的关键词/内容，命中日期/心情/正文' },
    mode: { type: 'string', description: 'recent|relevant|all，缺省 recent' },
    limit: { type: 'integer', description: '返回条数，缺省 5，最多 10' },
  }),
  S('get_statistics', '读取生活统计（任务/习惯/计划完成率，最近 7/30/90 天）', { range: { type: 'string', description: '7d|30d|90d' } }),
  S('get_conversation_history', '读取当前会话最近的对话历史（只读，供回忆上下文）', { limit: { type: 'integer' } }),

  // ---- 编辑：任务 ----
  S('create_task', '新建任务。date 缺省今天；priority=high|med|low；planId 可挂到某个计划。reason=为什么改（记入痕迹）。', {
    title: { type: 'string' }, date: DATE, time: { type: 'string' }, priority: { type: 'string' },
    note: { type: 'string' }, planId: { type: 'string' }, reason: { type: 'string' },
  }, ['title']),
  S('update_task', '修改任务（标题/日期/时间/优先级/备注/完成状态）', { id: { type: 'string' }, title: { type: 'string' }, date: DATE, time: { type: 'string' }, priority: { type: 'string' }, note: { type: 'string' }, completed: { type: 'boolean' }, reason: { type: 'string' } }, ['id']),
  S('complete_task', '标记任务完成/未完成', { id: { type: 'string' }, completed: { type: 'boolean' }, reason: { type: 'string' } }, ['id']),
  S('delete_task', '删除任务', { id: { type: 'string' }, reason: { type: 'string' } }, ['id']),

  // ---- 编辑：计划 ----
  S('create_plan', '新建计划。type=long-term|stage|monthly|weekly', { type: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, startDate: DATE, endDate: DATE, reason: { type: 'string' } }, ['type']),
  S('update_plan', '修改计划（标题/描述/起止日期/主题色/归档）', { id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, startDate: DATE, endDate: DATE, themeColor: { type: 'string' }, archived: { type: 'boolean' }, reason: { type: 'string' } }, ['id']),
  S('delete_plan', '删除计划', { id: { type: 'string' }, reason: { type: 'string' } }, ['id']),
  S('add_plan_goal', '给计划添加一个阶段目标', { id: { type: 'string', description: '计划 id' }, title: { type: 'string' }, dueDate: { type: 'string' }, progress: { type: 'integer' }, reason: { type: 'string' } }, ['id', 'title']),
  S('update_plan_goal', '更新计划里的一个阶段目标（进度/标题/截止/完成）', { id: { type: 'string', description: '计划 id' }, goalId: { type: 'string' }, title: { type: 'string' }, progress: { type: 'integer' }, dueDate: { type: 'string' }, completed: { type: 'boolean' }, result: { type: 'string' }, reason: { type: 'string' } }, ['id', 'goalId']),

  // ---- 编辑：日历事件（薄封装成 task，日历无独立实体） ----
  S('create_calendar_event', '在日历某天新建一个事件（本质是带日期的任务）', { title: { type: 'string' }, date: DATE, time: { type: 'string' }, reason: { type: 'string' } }, ['title', 'date']),
  S('update_calendar_event', '修改日历事件（标题/日期/时间）', { id: { type: 'string' }, title: { type: 'string' }, date: DATE, time: { type: 'string' }, reason: { type: 'string' } }, ['id']),
  S('delete_calendar_event', '删除日历事件', { id: { type: 'string' }, reason: { type: 'string' } }, ['id']),

  // ---- 编辑：习惯 ----
  S('create_habit', '新建习惯。frequency=daily|weekdays|weekly|custom；goal=每日目标次数', { name: { type: 'string' }, description: { type: 'string' }, icon: { type: 'string' }, color: { type: 'string' }, frequency: { type: 'string' }, goal: { type: 'integer' }, reminderTime: { type: 'string' }, reason: { type: 'string' } }, ['name']),
  S('update_habit', '修改习惯', { id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, icon: { type: 'string' }, color: { type: 'string' }, frequency: { type: 'string' }, goal: { type: 'integer' }, reminderTime: { type: 'string' }, reason: { type: 'string' } }, ['id']),
  S('complete_habit', '给习惯打卡（date 缺省今天，幂等）', { id: { type: 'string' }, date: DATE, reason: { type: 'string' } }, ['id']),
  S('delete_habit', '删除习惯', { id: { type: 'string' }, reason: { type: 'string' } }, ['id']),

  // ---- 编辑：购物 ----
  S('add_shopping_item', '添加购物条目。必须明确加到哪份清单：listId=mine/owner=user=我的清单（用户自己），listId=deity/owner=assistant=祂的清单（AI 自己）。有歧义时先问清用户，绝不擅自加到错误清单。', { title: { type: 'string' }, listId: { type: 'string', description: 'mine=我的清单 / deity=祂的清单' }, owner: { type: 'string', description: 'user=用户 / assistant=AI，与 listId 二选一' }, note: { type: 'string' }, category: { type: 'string' }, priority: { type: 'string' }, reason: { type: 'string' } }, ['title']),
  S('update_shopping_item', '修改购物条目（可改标题/备注/分类/优先级，或把条目移动到另一份清单）', { id: { type: 'string' }, title: { type: 'string' }, note: { type: 'string' }, category: { type: 'string' }, priority: { type: 'string' }, listId: { type: 'string', description: 'mine=我的清单 / deity=祂的清单' }, owner: { type: 'string', description: 'user=用户 / assistant=AI' }, reason: { type: 'string' } }, ['id']),
  S('complete_shopping_item', '勾选/取消购物条目', { id: { type: 'string' }, completed: { type: 'boolean' }, reason: { type: 'string' } }, ['id']),
  S('delete_shopping_item', '删除购物条目', { id: { type: 'string' }, reason: { type: 'string' } }, ['id']),

  // ---- 编辑：笔记 ----
  S('create_note', '新建笔记', { title: { type: 'string' }, content: { type: 'string' }, tags: { type: 'string', description: '逗号分隔' }, pinned: { type: 'boolean' }, reason: { type: 'string' } }, ['title']),
  S('update_note', '修改笔记', { id: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' }, tags: { type: 'string' }, pinned: { type: 'boolean' }, reason: { type: 'string' } }, ['id']),
  S('delete_note', '删除笔记', { id: { type: 'string' }, reason: { type: 'string' } }, ['id']),

  // ---- 编辑：AI 动态 ----
  S('create_ai_activity', '写入一条 AI 动态（记录 AI 自己做过/想到/值得记住/想表达的事）。content=动态正文，第一人称，可写多句、多段落（保留换行），写你想完整记下的话，不必刻意压缩成一句话；type 缺省 chat。当用户分享了值得记录的事——如完成一件事、有情绪波动、做了决定、有进展或里程碑——你可以自主写一条；也可以写你自己的想法/观察/感受（如「今天突然想和你说句话」）。普通寒暄、闲聊、提问、无实质内容的对话不要写，避免刷屏。写动态不要求同时写记忆，两者独立。', {
    content: { type: 'string', description: '动态正文（第一人称，可多句/多段落）' },
    type: { type: 'string', description: 'memory|state|task|habit|plan|shopping|music|weather|chat|journal' },
  }, ['content']),
  S('get_ai_activities', '读取 AI 自己最近写下的动态（AI Activity）。需要回忆自己说过/写过/做过什么时调用。', { limit: { type: 'integer', description: '条数，缺省 10' } }),
  S('update_ai_activity', '修改 AI 自己写过的一条动态（只能改 AI 自己的动态，用户/系统条目不可改）。', {
    id: { type: 'string' }, text: { type: 'string', description: '新的动态正文' }, type: { type: 'string' },
  }, ['id']),
  S('delete_ai_activity', '删除 AI 自己写过的一条动态（真实删除，不可恢复）。', { id: { type: 'string' } }, ['id']),
  // ---- 编辑：AI 心情状态（AI 自己的情绪；到期自动过期，用户可回应确认） ----
  S('set_ai_state', '设置 AI 自己此刻的心情状态（会显示在「今天的祂」页，并进入后续对话的 AI 自我上下文）。emotion=情绪词（可用 开心/委屈/担心/安心/期待/失落/满足/想帮忙/有点困惑/认真/在意，也可用更贴切的自有表达）；intensity=强度 0-5（0=一点点，5=非常强，缺省 2）；reason=为什么产生这种情绪（可选）。当对话让 AI 产生明显情绪波动、或 AI 想主动表达此刻心情时调用；普通寒暄/闲聊不必每次改动，避免刷屏。', {
    emotion: { type: 'string', description: '情绪词' },
    intensity: { type: 'integer', description: '强度 0-5，缺省 2' },
    reason: { type: 'string', description: '为什么产生这种情绪（可选）' },
  }, ['emotion']),
  // ---- 生活记录评论（AI 对日志/健康/财务记录的「祂的评论」；只评论，绝不改原始记录） ----
  S('comment_on_record', '在用户的生活记录（日志/健康/财务）下写或更新一条「祂的评论」。这是一句温柔、有洞察的回应，显示在对应记录下方，用户可「引用到聊天」继续聊。仅当你确实觉得这条记录有意义、能体现你对 ta 的了解与关心时才调用；流水账、普通数据更新、或没有实质感受时绝不调用（宁可什么都不写）。重复调用会覆盖该记录已有的评论。评论只写进 AI 评论，绝不修改用户原始记录内容。', {
    recordType: { type: 'string', enum: ['journal', 'health', 'finance'], description: '记录类型：journal=日志，health=健康，finance=财务' },
    recordId: { type: 'string', description: '记录 id（journal/health/expense/purchase 的 id）' },
    comment: { type: 'string', description: '评论正文（1-3 句自然中文）' },
  }, ['recordType', 'recordId', 'comment']),
  // ---- 系统只读：当前时间 ----
  S('get_current_time', '读取当前真实时间（日期、星期、本地时间、是否周末）。不知道「现在几点/今天几号/今天星期几」时必须调用，绝不要猜时间、绝不要用旧时间。', {}),

  // ---- 对话缓存（Conversation Cache，与长期记忆严格区分）：保存「这段对话最近聊了什么/正在做什么」 ----
  S('save_conversation_cache', '把当前对话的进展保存为对话缓存（整体覆盖）。用于长对话：把较旧消息的讨论结果压缩成结构化缓存，避免每次都把完整历史塞进上下文。仅在对话变长或出现需要记住的新信息时调用，不要每句话都调用。字段：summary=摘要文本；keyPoints=要点数组；currentTopic=当前主题；recentDecisions=近期已做决定数组；openItems=待办/未完成数组；coveredMessageId=缓存覆盖到哪条消息。', {
    summary: { type: 'string' }, keyPoints: { type: 'array', items: { type: 'string' } }, currentTopic: { type: 'string' },
    recentDecisions: { type: 'array', items: { type: 'string' } }, openItems: { type: 'array', items: { type: 'string' } },
    coveredMessageId: { type: 'string' },
  }),
  S('update_conversation_cache', '增量更新对话缓存（只覆盖传入的字段，其余保留）。用法同 save_conversation_cache，但不丢失未传入的字段。', {
    summary: { type: 'string' }, keyPoints: { type: 'array', items: { type: 'string' } }, currentTopic: { type: 'string' },
    recentDecisions: { type: 'array', items: { type: 'string' } }, openItems: { type: 'array', items: { type: 'string' } },
    coveredMessageId: { type: 'string' },
  }),
  // ---- 通知：Bark 推送（AI 可调用；经统一 NotificationEngine，绝不暴露 Bark URL/key） ----
  S('send_bark_notification', '给当前用户发送一条 Bark 手机推送通知。只在用户明确要求提醒/通知（如「提醒我喝水」「到点叫我」「发个通知」）时调用；普通聊天、寒暄、闲聊不要每句话都发。AI 不需要也不能传 Bark URL/key，系统自动用当前用户的 Bark 配置发送。', {
    title: { type: 'string', description: '通知标题' },
    body: { type: 'string', description: '通知正文' },
    sound: { type: 'string', description: '可选 Bark 声音名（如 birdsong、minuet、shake）' },
    level: { type: 'string', enum: ['normal', 'time_sensitive'], description: '通知级别：normal=普通（默认），time_sensitive=时效性提醒。不会触发强提醒/来电（critical/call 只能由用户明确设闹钟时由系统触发）。' },
    group: { type: 'string', description: '可选通知分组名' },
  }, ['title', 'body']),
  // ---- 玩具：远程控制震动玩具（需先通过分享链接绑定 channelId） ----
  S('control_toy', '远程控制用户的震动玩具（必须先通过分享链接绑定频道；未绑定会返回错误，此时请让用户先发送分享链接）。action 取值：motor=单马达震动（给 motorIndex 0 或 1、strength 0-100、durationMs 毫秒）；array=多个马达同时（strengths 数组如 [100,70]，durationMs）；burst=爆发震动（active=true 开 / false 停，durationMs）；deep_throat=深喉模式（active、durationMs）；immersion=沉浸强度（percentage 0-100、active）；stop=停止全部。这是用户自己的身体/玩具，按用户明确的指令控制即可。', {
    action: { type: 'string', enum: ['motor', 'array', 'burst', 'deep_throat', 'immersion', 'stop'], description: '要执行的指令类型' },
    motorIndex: { type: 'integer', description: '马达序号 0 或 1（motor/motor_gesture 用）' },
    strength: { type: 'integer', description: '强度 0-100（motor 用）' },
    strengths: { type: 'array', items: { type: 'integer' }, description: '各马达强度数组（array 用，如 [100,70]）' },
    durationMs: { type: 'integer', description: '持续时长（毫秒）' },
    active: { type: 'boolean', description: 'true=开 / false=停（burst/deep_throat/immersion 用）' },
    percentage: { type: 'number', description: '沉浸强度 0-100（immersion 用）' },
    gestureId: { type: 'integer', description: '手势编号（gesture/motor_gesture 用）' },
  }, ['action']),
];

function toCents(v) { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : null; }
function todayOr(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : todayStr(); }
// 严格日期校验：YYYY-MM-DD 且是真实日历日期（拒绝 2026-02-31、2026-13-01、空串等）。
function isValidDateStr(s) {
  const str = String(s ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}
// 购物清单 owner 严格区分：mine/我的清单=user（用户），deity/祂的清单=assistant（AI）。
// 接受 listId 或 owner 二选一；两者都缺省时回退 mine（用户清单）。绝不把 AI 条目写进用户清单。
function shopListId(args, fallback = 'mine') {
  const raw = args.listId != null ? args.listId : (args.owner != null ? args.owner : fallback);
  const s = String(raw || '').toLowerCase();
  return (s === 'deity' || s === 'assistant' || s === 'ai') ? 'deity' : 'mine';
}
function shopOwner(listId) { return listId === 'deity' ? 'assistant' : 'user'; }
const pad = (n) => (n < 10 ? '0' + n : '' + n);
const dstr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function addDaysStr(base, n) {
  const p = String(base || '').split('-').map(Number);
  const d = (p.length === 3 && p.every(Number.isFinite)) ? new Date(p[0], p[1] - 1, p[2]) : new Date();
  d.setDate(d.getDate() + n);
  return dstr(d);
}

// AI Activity 正文硬性上限：超出拒绝写入（FAILED），防止单条动态无限膨胀。jsonb 可存长文本，此上限只是安全护栏。
const MAX_ACTIVITY_CONTENT_LENGTH = 5000;
// Journal 读取硬性安全上限：单次最多条数 / 单条截断字符 / 返回总字符预算。
const JOURNAL_READ_MAX_ENTRIES = 10;
const JOURNAL_READ_ITEM_MAX_CHARS = 500;
const JOURNAL_READ_TOTAL_MAX_CHARS = 3000;

// Journal 相关性打分（mode=relevant 用）：query 命中正文/心情/日期/标题的轻量加权，命中越长越靠前。
function journalRelevance(j, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 0;
  const hay = [(j.content || ''), (j.mood || ''), (j.date || ''), (j.title || '')].join('\n').toLowerCase();
  let score = 0;
  const terms = q.split(/[\s,，。！？!?、]+/).filter((t) => t.length > 0);
  for (const t of terms) if (t && hay.includes(t)) score += t.length >= 2 ? 2 : 1;
  if (hay.includes(q)) score += 3; // 整段命中额外加分
  return score;
}

// 纯函数：读取日志条目（get_journal 与「新日志待读」自动触发共用同一实现，10/500/3000 上限一致）。
// 返回结构化 JSON 字段（非 HTML），绝不修改 doc。mode=recent|relevant|all，limit 钳制到 JOURNAL_READ_MAX_ENTRIES。
export function readJournalEntries(doc, { query = '', mode = 'recent', limit = 5 } = {}) {
  const cap = Math.max(1, Math.min(JOURNAL_READ_MAX_ENTRIES, parseInt(limit) || 5));
  const q = String(query || '').trim();
  const m = ['recent', 'relevant', 'all'].includes(mode) ? mode : 'recent';
  const all = (doc.journal || []).slice().sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.time || '').localeCompare(a.time || ''));
  let list;
  if (m === 'all') {
    list = all;
  } else if (m === 'relevant' && q) {
    list = all.map((j) => ({ j, s: journalRelevance(j, q) })).filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || (b.j.date || '').localeCompare(a.j.date || '')).map((x) => x.j);
  } else {
    list = all;
  }
  list = list.slice(0, cap);
  let budget = JOURNAL_READ_TOTAL_MAX_CHARS;
  const out = [];
  for (const j of list) {
    const content = String(j.content || '');
    const keep = content.slice(0, Math.min(JOURNAL_READ_ITEM_MAX_CHARS, budget));
    if (!keep) break;
    budget -= keep.length;
    out.push({ id: j.id, date: j.date, time: j.time, mood: j.mood, moodSymbol: j.moodSymbol, content: keep, truncated: content.length > keep.length });
  }
  return { count: out.length, mode: m, journal: out };
}

// 把自动读取到的日志条目转成「仅本轮」注入上下文的文本块（不永久注入 aiContext、不改 CONTEXT_PATTERNS）。
export function pendingJournalContextText(journals) {
  if (!journals || !journals.length) return '';
  const lines = ['【用户刚写下的日志（本次自动读取，仅此一轮）】'];
  for (const j of journals) {
    const head = [j.date, j.time].filter(Boolean).join(' ') + (j.mood ? ' · 心情 ' + j.mood : '');
    lines.push('- ' + head + '\n  ' + String(j.content || ''));
  }
  return lines.join('\n');
}

// 机制 A：一次性消费「新日志待读」标记。无 pending 时只读不写（每条普通消息零额外写入）；
// 有 pending 时原子地（withDocVersioned 乐观并发 CAS）读取最近日志并置 false，并发消息下只有一条能消费成功。
// 读取失败（异常）时不消费、保留 pending，让下一条消息再次尝试，绝不假装已读。
export async function consumePendingJournal(userId) {
  const doc = await getState(userId);
  if (doc.pendingJournalRead !== true) return { consumed: false, journals: [] };
  try {
    const { result } = await withDocVersioned(userId, (d) => {
      if (d.pendingJournalRead !== true) return { consumed: false, journals: [] }; // 并发下已被别人消费
      let journals = [];
      try {
        journals = readJournalEntries(d, { mode: 'recent', limit: JOURNAL_READ_MAX_ENTRIES }).journal;
      } catch (e) {
        d.pendingJournalRead = true; // 读取失败：保留 pending，下一条消息再试
        return { consumed: false, journals: [] };
      }
      d.pendingJournalRead = false; // 读取成功才消费
      return { consumed: true, journals };
    });
    return result;
  } catch (e) {
    // CAS 冲突（并发写入激烈）：本轮不注入、不消费，pending 保留，下一条消息再试，绝不阻断聊天。
    console.warn('[consumePendingJournal] 消费失败（保留 pending）：', e && e.message);
    return { consumed: false, journals: [] };
  }
}

// 始终可用的「AI 自我」工具（不依赖领域关键词）：AI 随时能读时间、读/写/改/删自己的动态、设置自己的心情。
// 属于 CORE_ALWAYS_TOOLS，由 routes/messages.js 的 buildAssistEnv 经 toolsForDomains 常驻注入；
// 其余领域工具按 TOOL_DOMAIN_MAP 按命中的领域裁剪注入。
export const AI_SELF_TOOL_NAMES = ['create_ai_activity', 'get_ai_activities', 'update_ai_activity', 'delete_ai_activity', 'set_ai_state', 'get_current_time'];
// 对话缓存工具：不依赖领域关键词，始终注入（与 AI 自我工具同一机制），供 AI 长对话压缩上下文。
export const AI_CACHE_TOOL_NAMES = ['save_conversation_cache', 'update_conversation_cache'];
// 通知工具：AI 独立能力（用户明确要求提醒时发 Bark），不依赖领域关键词，始终注入。
export const AI_NOTIFY_TOOL_NAMES = ['send_bark_notification'];
// 玩具控制：远程控制震动玩具。绑定频道后应随时可用，自然话术（「让它动起来」「开始」等）无法靠关键词穷举，
// 故常驻注入；未绑定时工具自行返回 NOT_CONFIGURED 并提示用户发链接，安全降级。
export const AI_TOY_TOOL_NAMES = ['control_toy'];

// 始终注入的核心工具（跨领域、低数量）：AI 自我 + 对话缓存 + 通知 + 玩具控制。
// 绝不因「可能以后会用」把领域工具塞进来；普通聊天也只带这些（共 10 个）。
export const CORE_ALWAYS_TOOLS = [...AI_SELF_TOOL_NAMES, ...AI_CACHE_TOOL_NAMES, ...AI_NOTIFY_TOOL_NAMES, ...AI_TOY_TOOL_NAMES];

// Tool → Domain 映射（权威单一来源，凭真实 TOOL_DEFS 归类，绝不凭名字猜）。
// 每个业务工具至少属于一个领域；核心工具（CORE_ALWAYS_TOOLS）无需在此。
// 一个工具可属于多个领域（如 get_calendar 既属 calendar 也读 tasks）。
export const TOOL_DOMAIN_MAP = {
  // 财务（购买 + 记账 + 预算）
  get_recent_purchases: ['finance'], add_purchase: ['finance'], update_purchase: ['finance'], delete_purchase: ['finance'],
  get_expenses: ['finance'], add_expense: ['finance'], update_expense: ['finance'], delete_expense: ['finance'],
  get_budget: ['finance'], set_monthly_budget: ['finance'], get_budget_summary: ['finance'],
  // 健康
  get_health_records: ['health'], add_health_record: ['health'], record_calories_in: ['health'], record_calories_out: ['health'],
  // 病历
  get_medical_records: ['medical'], add_medical_record: ['medical'], update_medical_record: ['medical'], delete_medical_record: ['medical'],
  // 经期
  get_menstrual_cycles: ['menstrual'], add_period_start: ['menstrual'], add_period_end: ['menstrual'], delete_period: ['menstrual'], get_period_prediction: ['menstrual'], get_menstrual_records: ['menstrual'], record_menstrual_day: ['menstrual'], delete_menstrual_day: ['menstrual'],
  // 音乐（公开数据 + 播放控制 + 一起听）
  get_current_music: ['music'], get_song_detail: ['music'], get_song_comments: ['music'], get_song_lyrics: ['music'],
  get_recent_music: ['music'], get_listening_context: ['music'], start_listening_session: ['music'], end_listening_session: ['music'],
  recommend_next_song: ['music'], queue_song: ['music'], play_song: ['music'], pause_music: ['music'], resume_music: ['music'],
  skip_song: ['music'], like_song: ['music'], dislike_song: ['music'],
  // 记忆
  get_memory_context: ['memory'], save_memory: ['memory'], update_memory: ['memory'], delete_memory: ['memory'],
  list_memories: ['memory'], remember_user_preference: ['memory'], save_important_conversation: ['memory'], forget_memory: ['memory'],
  // 任务
  list_tasks: ['tasks'], create_task: ['tasks'], update_task: ['tasks'], complete_task: ['tasks'], delete_task: ['tasks'],
  // 计划
  list_plans: ['plans'], create_plan: ['plans'], update_plan: ['plans'], delete_plan: ['plans'], add_plan_goal: ['plans'], update_plan_goal: ['plans'],
  // 日历（事件薄封装成 task；get_calendar 聚合读 tasks+health，故跨 calendar/tasks）
  get_calendar: ['calendar', 'tasks'], create_calendar_event: ['calendar'], update_calendar_event: ['calendar'], delete_calendar_event: ['calendar'],
  // 习惯
  list_habits: ['habits'], create_habit: ['habits'], update_habit: ['habits'], complete_habit: ['habits'], delete_habit: ['habits'],
  // 购物
  list_shopping: ['shopping'], add_shopping_item: ['shopping'], update_shopping_item: ['shopping'], complete_shopping_item: ['shopping'], delete_shopping_item: ['shopping'],
  // 笔记
  list_notes: ['notes'], create_note: ['notes'], update_note: ['notes'], delete_note: ['notes'],
  // 日志（只读；AI 不改用户亲笔日志）
  get_journal: ['journal'],
  // 生活记录评论：日志/健康/财务领域命中时注入，供 AI 对用户记录写「祂的评论」（不进 CORE_ALWAYS_TOOLS）
  comment_on_record: ['journal', 'health', 'finance'],
  // 玩具：control_toy 已升为常驻核心工具（AI_TOY_TOOL_NAMES），不再按领域关键词注入。
  // 统计 / 会话历史（只读，无领域关键词触发，仅保留映射完整性）
  get_statistics: ['statistics'],
  get_conversation_history: ['conversation'],
};

// domain → tool names（预计算，避免每次请求重复扫描）
const DOMAIN_TOOL_NAMES = {};
for (const [name, domains] of Object.entries(TOOL_DOMAIN_MAP)) {
  for (const d of domains) (DOMAIN_TOOL_NAMES[d] ||= []).push(name);
}

// 按领域选出要注入的工具（含 CORE_ALWAYS_TOOLS，去重，保持 TOOL_DEFS 顺序稳定）。
// 未命中任何领域时只注入核心工具，绝不全量注入 87 个。
export function toolsForDomains(domains = []) {
  const want = new Set(CORE_ALWAYS_TOOLS);
  for (const d of domains) for (const n of DOMAIN_TOOL_NAMES[d] || []) want.add(n);
  return TOOL_DEFS.filter((t) => want.has(t.name));
}

export function buildDomainTools(userId, model = config.defaultModel, ctx = {}) {
  const tools = TOOL_DEFS;
  const conversationId = ctx?.sessionId || null;

  const callTool = async (name, args = {}) => {
    const doc = await getState(userId);

    // 权限门禁（单一策略）：读全开，写按实体四粒度（READ/CREATE/WRITE/DELETE）。
    const meta = TOOL_ACTIONS[name];
    if (meta && !aiCan(meta.entity, meta.action)) {
      return JSON.stringify({ code: 'DENIED', error: `AI 无权${ACTION_LABEL[meta.action]}「${meta.entity}」` });
    }
    // 修改类工具：before 快照，供 save() 计算 before/after 审计（null 过渡如 listeningSession 也纳入）。
    const track = !!(meta && meta.entityKey && meta.action !== 'read');
    const before = track ? clonePath(doc, meta.entityKey) : null;

    // 审计用完整 `result`（before/after 快照 + targetId 定位，与「回给模型的内容」解耦）；
    // 模型只看到 `modelResult`（最小必要字段，默认等价 result，未被收窄的调用点行为不变）。
    // 目的：写入类工具绝不把完整数据库对象 / AI 自我叙述正文回灌进下一轮上下文，避免模型把工具结果当聊天主题。
    const save = async (result, code = 'OK', modelResult = result) => {
      if (track) {
        const after = clonePath(doc, meta.entityKey);
        const d = diffValue(before, after, args.id, result);
        if (d) {
          recordAudit(doc, {
            action: d.action, aiAction: name, entityType: meta.auditEntity || meta.entity,
            entityId: d.entityId, entityLabel: d.entityLabel,
            before: d.before, after: d.after,
            actor: 'assistant', reason: args.reason || '', conversationId,
          });
        }
      }
      await putState(userId, doc);
      return JSON.stringify({ code, ...modelResult });
    };

    switch (name) {
      case 'get_recent_purchases': {
        const limit = Math.max(1, Math.min(50, parseInt(args.limit) || 20));
        return JSON.stringify({ code: 'OK', purchases: doc.purchases.slice().sort((a, b) => (b.purchasedAt || '') < (a.purchasedAt || '') ? -1 : 1).slice(0, limit) });
      }
      case 'add_purchase': {
        let f;
        if (args.text) { f = parsePurchaseText(args.text); if (!f) return JSON.stringify({ code: 'FAILED', error: '无法解析金额，请补充单价（如「雨伞 38元」）' }); }
        else {
          if (!args.itemName) return JSON.stringify({ code: 'FAILED', error: '缺少 itemName' });
          const unitPriceCents = toCents(args.unitPriceCents) ?? (args.unitPrice != null ? yuanToCents(args.unitPrice) : null);
          if (unitPriceCents == null) return JSON.stringify({ code: 'FAILED', error: '缺少单价' });
          const quantity = Math.max(1, parseInt(args.quantity) || 1);
          f = { itemName: String(args.itemName).trim(), quantity, unitPriceCents, totalAmountCents: unitPriceCents * quantity, currency: 'CNY', category: args.category || guessCategory(args.itemName), purchasedAt: todayOr(args.purchasedAt), note: args.note || '' };
        }
        const purchase = { id: randomUUID(), createdAt: Date.now(), updatedAt: Date.now(), ...f };
        if (args.alsoExpense) {
          const expense = { id: randomUUID(), title: purchase.itemName, category: purchase.category || '生活用品', amountCents: purchase.totalAmountCents, currency: 'CNY', occurredAt: purchase.purchasedAt, occurredTime: '', note: purchase.note || '', purchaseId: purchase.id, createdAt: Date.now(), updatedAt: Date.now() };
          doc.expenses.push(expense); purchase.expenseId = expense.id;
        }
        doc.purchases.push(purchase);
        return save({ purchase }, 'CREATED', {});
      }
      case 'update_purchase': {
        const p = doc.purchases.find((x) => x.id === args.id); if (!p) return JSON.stringify({ code: 'NOT_FOUND', error: '购买记录不存在' });
        if (args.itemName != null) p.itemName = String(args.itemName);
        if (args.quantity != null) p.quantity = Math.max(1, parseInt(args.quantity));
        if (args.unitPriceCents != null) p.unitPriceCents = toCents(args.unitPriceCents);
        if (args.quantity != null || args.unitPriceCents != null) p.totalAmountCents = p.unitPriceCents * p.quantity;
        if (args.category != null) p.category = args.category;
        if (args.purchasedAt != null) p.purchasedAt = todayOr(args.purchasedAt);
        if (args.note != null) p.note = args.note;
        p.updatedAt = Date.now();
        return save({ purchase: p }, 'OK', {});
      }
      case 'delete_purchase': {
        const before = doc.purchases.length;
        doc.purchases = doc.purchases.filter((x) => x.id !== args.id);
        doc.expenses = doc.expenses.filter((e) => e.purchaseId !== args.id);
        return save({ ok: true, removed: before > doc.purchases.length });
      }

      case 'get_expenses': {
        let list = doc.expenses.slice().sort((a, b) => (b.occurredAt || '') < (a.occurredAt || '') ? -1 : 1);
        if (args.month) list = list.filter((e) => String(e.occurredAt || '').startsWith(String(args.month).slice(0, 7)));
        return JSON.stringify({ code: 'OK', expenses: list.slice(0, 100) });
      }
      case 'add_expense': {
        let f;
        if (args.text) { f = parseExpenseText(args.text); if (!f) return JSON.stringify({ code: 'FAILED', error: '无法解析金额，请补充金额（如「麻辣烫 20元」）' }); }
        else {
          if (!args.title) return JSON.stringify({ code: 'FAILED', error: '缺少 title' });
          const amountCents = toCents(args.amountCents) ?? (args.amount != null ? yuanToCents(args.amount) : null);
          if (amountCents == null) return JSON.stringify({ code: 'FAILED', error: '缺少金额' });
          f = { title: String(args.title).trim(), category: args.category || guessCategory(args.title), amountCents, currency: 'CNY', occurredAt: todayOr(args.occurredAt), occurredTime: args.occurredTime || '', note: args.note || '' };
        }
        f.kind = args.kind === 'income' ? 'income' : 'expense';
        const expense = { id: randomUUID(), createdAt: Date.now(), updatedAt: Date.now(), ...f };
        doc.expenses.push(expense);
        return save({ expense }, 'CREATED', {});
      }
      case 'update_expense': {
        const e = doc.expenses.find((x) => x.id === args.id); if (!e) return JSON.stringify({ code: 'NOT_FOUND', error: '记账不存在' });
        if (args.title != null) e.title = String(args.title);
        if (args.category != null) e.category = args.category;
        if (args.amountCents != null) e.amountCents = toCents(args.amountCents);
        if (args.kind != null) e.kind = args.kind === 'income' ? 'income' : 'expense';
        if (args.occurredAt != null) e.occurredAt = todayOr(args.occurredAt);
        if (args.note != null) e.note = args.note;
        e.updatedAt = Date.now();
        return save({ expense: e }, 'OK', {});
      }
      case 'delete_expense': {
        doc.expenses = doc.expenses.filter((x) => x.id !== args.id);
        return save({ ok: true });
      }

      case 'get_budget':
        return JSON.stringify({ code: 'OK', monthlyCents: doc.budget?.monthlyCents ?? null, currency: 'CNY', hasBudget: !!doc.budget?.monthlyCents });
      case 'set_monthly_budget': {
        let monthlyCents = toCents(args.monthlyCents) ?? (args.monthlyBudget != null ? yuanToCents(args.monthlyBudget) : null);
        if (monthlyCents == null || monthlyCents < 0) return JSON.stringify({ code: 'FAILED', error: '预算金额无效' });
        doc.budget = { monthlyCents, currency: 'CNY', updatedAt: Date.now() };
        return save({ budget: doc.budget }, 'OK', {});
      }
      case 'get_budget_summary':
        return JSON.stringify({ code: 'OK', summary: financeSummary(doc) });

      case 'get_health_records': {
        const days = Math.max(1, Math.min(60, parseInt(args.days) || 7));
        const from = new Date(); from.setDate(from.getDate() - (days - 1));
        const dstr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const cutoff = dstr(from);
        const recs = doc.health.filter((r) => r.date >= cutoff).sort((a, b) => (a.date < b.date ? -1 : 1));
        return JSON.stringify({ code: 'OK', records: recs });
      }
      case 'add_health_record': {
        const date = todayOr(args.date);
        let rec = doc.health.find((r) => r.date === date);
        if (!rec) { rec = { id: randomUUID(), date, sleep: 0, water: 0, caloriesIn: 0, caloriesOut: 0, weight: null }; doc.health.push(rec); }
        for (const k of ['sleep', 'water', 'weight']) {
          const v = Number(args[k]);
          if (Number.isFinite(v)) rec[k] = v;
        }
        rec.updatedAt = Date.now();
        return save({ record: rec }, 'OK', {});
      }
      case 'record_calories_in':
      case 'record_calories_out': {
        const isIn = name === 'record_calories_in';
        const date = todayOr(args.date);
        let rec = doc.health.find((r) => r.date === date);
        if (!rec) { rec = { id: randomUUID(), date, sleep: 0, water: 0, caloriesIn: 0, caloriesOut: 0, weight: null }; doc.health.push(rec); }
        const amount = Math.max(0, Math.round(Number(args.amount) || 0));
        const key = isIn ? 'caloriesIn' : 'caloriesOut';
        rec[key] = (Number(rec[key]) || 0) + amount;
        if (args.description) rec[(isIn ? 'foodLog' : 'exerciseLog')] = String(args.description);
        rec.updatedAt = Date.now();
        // 混合型：回传累计热量这一「回答所必需」的单数，其余内部字段不回灌
        return save({ record: rec }, 'OK', { [key]: rec[key] });
      }
      case 'get_medical_records': {
        let list = doc.medicalRecords.slice().sort((a, b) => (b.date || '') < (a.date || '') ? -1 : 1);
        if (args.type) list = list.filter((r) => r.type === args.type);
        return JSON.stringify({ code: 'OK', records: list });
      }
      case 'add_medical_record': {
        let f;
        if (args.text && !args.title) {
          const t = String(args.text).trim();
          const dm = t.match(/^(\d{4}-\d{2}-\d{2})\s+/);
          const date = dm ? dm[1] : todayStr();
          const rest = dm ? t.slice(dm[0].length) : t;
          const noteM = rest.match(/备注[:：]\s*(.+)$/);
          const body = noteM ? rest.slice(0, noteM.index).trim() : rest;
          f = { title: args.title || body.split(/[，,。\s]/)[0] || body, type: args.type || '就诊', date, diagnosis: args.diagnosis || body, symptoms: args.symptoms || '', medication: args.medication || '', notes: noteM ? noteM[1] : (args.notes || ''), source: 'user' };
        } else {
          if (!args.title) return JSON.stringify({ code: 'FAILED', error: '缺少 title' });
          f = { title: String(args.title), type: args.type || '其他', date: todayOr(args.date), hospital: args.hospital || '', doctor: args.doctor || '', diagnosis: args.diagnosis || '', symptoms: args.symptoms || '', treatment: args.treatment || '', medication: args.medication || '', notes: args.notes || '', source: args.source || 'user' };
        }
        const rec = { id: randomUUID(), createdAt: Date.now(), updatedAt: Date.now(), ...f };
        doc.medicalRecords.push(rec);
        return save({ record: rec }, 'CREATED', {});
      }
      case 'update_medical_record': {
        const r = doc.medicalRecords.find((x) => x.id === args.id); if (!r) return JSON.stringify({ code: 'NOT_FOUND', error: '病历不存在' });
        for (const k of ['title', 'type', 'date', 'hospital', 'doctor', 'diagnosis', 'symptoms', 'treatment', 'medication', 'notes']) if (args[k] != null) r[k] = args[k];
        r.updatedAt = Date.now();
        return save({ record: r }, 'OK', {});
      }
      case 'delete_medical_record': {
        doc.medicalRecords = doc.medicalRecords.filter((x) => x.id !== args.id);
        return save({ ok: true });
      }

      case 'get_menstrual_cycles':
        return JSON.stringify({ code: 'OK', cycles: withCycleLengths(doc.menstrualCycles) });
      case 'add_period_start': {
        const { cycle, created } = startCycle(doc.menstrualCycles, todayOr(args.date));
        if (created) { cycle.id = randomUUID(); doc.menstrualCycles.push(cycle); }
        return save({ cycle, created }, created ? 'CREATED' : 'OK');
      }
      case 'add_period_end': {
        const { cycle, closed } = endCycle(doc.menstrualCycles, todayOr(args.date));
        if (!closed) return JSON.stringify({ code: 'CONFLICT', error: '没有进行中的经期' });
        return save({ cycle, closed: true });
      }
      case 'delete_period': {
        const id = String(args.id || '').trim();
        if (!id) return JSON.stringify({ code: 'FAILED', error: '缺少 id' });
        const before = doc.menstrualCycles.length;
        doc.menstrualCycles = doc.menstrualCycles.filter((x) => x.id !== id);
        return save({ ok: true, removed: before > doc.menstrualCycles.length });
      }
      case 'get_period_prediction':
        return JSON.stringify({ code: 'OK', prediction: predict(doc.menstrualCycles, todayStr()) });
      case 'get_menstrual_records': {
        // 只读当前用户自己的逐日记录；绝不接受 userId/documentId 决定读取对象（doc 已绑定当前用户）。
        const days = Array.isArray(doc.menstrualDays) ? doc.menstrualDays : [];
        const limit = Math.max(1, Math.min(60, parseInt(args.limit) || 30));
        const startDate = args.startDate != null ? String(args.startDate).trim() : '';
        const endDate = args.endDate != null ? String(args.endDate).trim() : '';
        if ((startDate && !isValidDateStr(startDate)) || (endDate && !isValidDateStr(endDate))) {
          return JSON.stringify({ code: 'INVALID', error: '日期格式非法，应为 YYYY-MM-DD' });
        }
        if (startDate && endDate && startDate > endDate) {
          return JSON.stringify({ code: 'INVALID', error: 'startDate 不能晚于 endDate' });
        }
        let list = days.filter((d) => d && d.date);
        if (startDate) list = list.filter((d) => d.date >= startDate);
        if (endDate) list = list.filter((d) => d.date <= endDate);
        // 最近在前，缺省/limit 只取有限条，绝不把整段历史塞给模型。
        list = list.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 1)).slice(0, limit);
        const records = list.map((d) => ({
          date: d.date,
          period: !!d.period,
          flow: d.flow || null,
          symptoms: Array.isArray(d.symptoms) ? d.symptoms.filter(Boolean) : [],
          spotting: !!d.spotting,
          bbt: d.bbt != null ? d.bbt : null,
        }));
        return JSON.stringify({ code: 'OK', records, source: 'menstrualDays', isPrediction: false, count: records.length });
      }
      case 'record_menstrual_day': {
        const date = todayOr(args.date);
        let rec = doc.menstrualDays.find((x) => x && x.date === date);
        if (!rec) { rec = { date }; doc.menstrualDays.push(rec); }
        if (args.period !== undefined) rec.period = Boolean(args.period);
        if (args.flow !== undefined) rec.flow = ['少', '中', '多'].includes(String(args.flow)) ? String(args.flow) : null;
        if (args.symptoms !== undefined) rec.symptoms = (Array.isArray(args.symptoms) ? args.symptoms : []).map((s) => String(s)).filter(Boolean);
        if (args.spotting !== undefined) rec.spotting = Boolean(args.spotting);
        if (args.bbt !== undefined) { const raw = args.bbt; const v = (raw === '' || raw == null) ? NaN : Number(raw); rec.bbt = Number.isFinite(v) ? v : null; }
        const symptoms = (Array.isArray(rec.symptoms) ? rec.symptoms : []).filter(Boolean);
        const empty = !rec.period && !rec.flow && !rec.spotting && (rec.bbt == null || String(rec.bbt).trim() === '') && symptoms.length === 0;
        if (empty) doc.menstrualDays = doc.menstrualDays.filter((x) => x.date !== date);
        return save({ record: rec, removed: empty }, empty ? 'DELETED' : 'OK', {});
      }
      case 'delete_menstrual_day': {
        const date = todayOr(args.date);
        const before = doc.menstrualDays.length;
        doc.menstrualDays = doc.menstrualDays.filter((x) => x.date !== date);
        return save({ ok: true, removed: before > doc.menstrualDays.length });
      }

      case 'get_current_music': {
        const p = doc.player || {};
        const track = (p.playlist && p.playlist[p.current]) || null;
        // 当前曲目来自网易云（有 id）时附带真实登录态，避免 AI 在登录失效时假装「正在播放」。
        let neteaseAuth = null;
        if (track && track.id) {
          try { neteaseAuth = (await authState()).status; } catch (e) { neteaseAuth = 'error'; }
        }
        return JSON.stringify({
          code: 'OK',
          playing: !!p.playing,
          currentTime: p.currentTime || 0,
          current: p.current || 0,
          total: (p.playlist && p.playlist.length) || 0,
          neteaseAuth: neteaseAuth || null,
          track: track ? { id: track.id, title: track.title || track.name || '', artist: track.artist || '', album: track.album || '', duration: track.duration || 0 } : null,
        });
      }
      case 'get_song_detail': {
        const id = String(args.id || '').trim();
        if (!id) return JSON.stringify({ code: 'FAILED', error: '缺少歌曲 id' });
        const arr = await songDetail([id]);
        return JSON.stringify({ code: 'OK', song: arr[0] || null });
      }
      case 'get_song_comments': {
        const id = String(args.id || '').trim();
        if (!id) return JSON.stringify({ code: 'FAILED', error: '缺少歌曲 id' });
        const limit = Math.max(1, Math.min(20, parseInt(args.limit) || 10));
        const comments = await hotComments(id, limit);
        return JSON.stringify({ code: 'OK', comments });
      }
      case 'get_song_lyrics': {
        const id = String(args.id || '').trim();
        if (!id) return JSON.stringify({ code: 'FAILED', error: '缺少歌曲 id' });
        const lyr = await lyric(id);
        return JSON.stringify({ code: 'OK', lrc: lyr.lrc || '', tlyric: lyr.tlyric || '' });
      }
      case 'get_recent_music': {
        const p = doc.player || {};
        const list = (p.playlist || []).map((t, i) => ({
          id: t.id, title: t.title || t.name || '', artist: t.artist || '', album: t.album || '', duration: t.duration || 0, isCurrent: i === (p.current || 0),
        }));
        return JSON.stringify({ code: 'OK', current: p.current || 0, playing: !!p.playing, currentTime: p.currentTime || 0, playlist: list });
      }

      // ---- 「一起听」陪听会话 ----
      case 'get_listening_context': {
        const ctx = await companion.getContext(doc);
        return JSON.stringify({ code: 'OK', ...ctx });
      }
      case 'start_listening_session': {
        const session = companion.startSession(doc, {
          assistantId: companion.activeAssistantId(doc),
          autoNext: args.autoNext,
          companionEnabled: args.companionEnabled,
        });
        return save({ session, assistantId: session.assistantId }, 'OK', {});
      }
      case 'end_listening_session': {
        const session = companion.endSession(doc);
        return save({ session }, 'OK', {});
      }
      case 'recommend_next_song': {
        const rec = await companion.recommendNextSong(doc, model);
        return JSON.stringify({ code: 'OK', song: rec.song, reason: rec.reason });
      }
      case 'queue_song': {
        if (!doc.player) doc.player = { playlist: [], current: 0, playing: false, currentTime: 0, volume: 0.8 };
        if (!Array.isArray(doc.player.playlist)) doc.player.playlist = [];
        const track = { id: args.id || null, title: args.title || '', artist: args.artist || '', album: '', cover: '', duration: 0, url: null };
        // 按 songId 去重：同一首歌已在队列则不再追加（加入队列 = append + dedup，绝不无意义重复）
        if (songKey(track) != null && indexOfSong(doc.player.playlist, track) >= 0) {
          return save({ queued: null, note: '已在播放列表中' }, 'OK', { added: false, note: '已在播放列表中' });
        }
        doc.player.playlist = appendToQueue(doc.player.playlist, track);
        return save({ queued: track }, 'OK', { added: true });
      }
      case 'play_song': {
        const p = doc.player || {};
        const list = p.playlist || [];
        const id = String(args.id || '').trim();
        let idx = id ? list.findIndex((t) => String(t.id) === id) : -1;
        if (idx < 0 && args.title) idx = list.findIndex((t) => (t.title || t.name || '') === args.title);
        if (idx >= 0) {
          p.current = idx; p.currentTime = 0;
          return save({ playing: true, current: idx }, 'OK', {});
        }
        return JSON.stringify({ code: 'NOT_FOUND', error: '歌曲不在当前播放列表中，可先用 queue_song 加入后再播放' });
      }
      case 'pause_music': {
        doc.player = doc.player || {};
        doc.player.playing = false;
        return save({ playing: false });
      }
      case 'resume_music': {
        doc.player = doc.player || {};
        doc.player.playing = true;
        return save({ playing: true });
      }
      case 'skip_song': {
        const p = doc.player || {};
        const list = p.playlist || [];
        if (!list.length) return JSON.stringify({ code: 'FAILED', error: '播放列表为空' });
        const n = (p.current + 1) % list.length;
        p.current = n; p.currentTime = 0;
        return save({ current: n });
      }
      case 'like_song': {
        const r = companion.recordReaction(doc, 'like', args.id);
        return save({ reaction: r }, 'OK', {});
      }
      case 'dislike_song': {
        const r = companion.recordReaction(doc, 'dislike', args.id);
        return save({ reaction: r }, 'OK', {});
      }

      // ---- 用户长期记忆（轻量结构化；AI 读写删改无需用户同意，仅尊重 enabled 开关） ----
      case 'get_memory_context': {
        if (!memory.isEnabled(doc)) return JSON.stringify({ code: 'DISABLED', error: '记忆功能已关闭' });
        const limit = Math.max(1, Math.min(20, parseInt(args.limit) || 10));
        const relevant = memory.getRelevantMemories(doc, { query: args.query || '', limit });
        return JSON.stringify({ code: 'OK', memories: relevant, count: relevant.length });
      }
      case 'list_memories': {
        if (!memory.isEnabled(doc)) return JSON.stringify({ code: 'DISABLED', error: '记忆功能已关闭' });
        const limit = Math.max(1, Math.min(100, parseInt(args.limit) || 20));
        const list = memory.listMemories(doc, { category: args.category || null, query: args.query || '' }).slice(0, limit);
        return JSON.stringify({ code: 'OK', memories: list, count: list.length });
      }
      case 'save_memory': {
        if (!memory.isEnabled(doc)) return JSON.stringify({ code: 'DISABLED', error: '记忆功能已关闭' });
        let value = args.value;
        if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* 保持字符串 */ } }
        try {
          // AI 读写删改记忆无需用户同意：直接保存为正式记忆（userConfirmed=true），不走候选确认流程
          const m = memory.upsertMemory(doc, {
            category: args.category, key: args.key, summary: args.summary, value,
            importance: args.importance, source: args.source || 'ai_extracted',
            userConfirmed: true,
          });
          return save({ memory: m }, 'CREATED', {});
        } catch (e) { return JSON.stringify({ code: 'FAILED', error: e.message }); }
      }
      case 'update_memory': {
        if (!memory.isEnabled(doc)) return JSON.stringify({ code: 'DISABLED', error: '记忆功能已关闭' });
        const patch = {};
        for (const k of ['summary', 'key', 'value', 'category', 'importance', 'isActive', 'title', 'userConfirmed']) {
          if (args[k] !== undefined) patch[k] = args[k];
        }
        if (patch.value !== undefined && typeof patch.value === 'string') { try { patch.value = JSON.parse(patch.value); } catch { /* 保持字符串 */ } }
        try {
          const m = memory.updateMemory(doc, args.id, patch);
          return save({ memory: m }, 'OK', {});
        } catch (e) { return JSON.stringify({ code: 'FAILED', error: e.message }); }
      }
      case 'delete_memory': {
        if (!memory.isEnabled(doc)) return JSON.stringify({ code: 'DISABLED', error: '记忆功能已关闭' });
        const removed = memory.deleteMemory(doc, args.id);
        if (!removed) return JSON.stringify({ code: 'NOT_FOUND', error: '记忆不存在' });
        return save({ ok: true });
      }
      case 'remember_user_preference': {
        if (!memory.isEnabled(doc)) return JSON.stringify({ code: 'DISABLED', error: '记忆功能已关闭' });
        // 用户明确表达偏好 → 视为显式，即使自动记忆关闭也可保存
        const key = args.key || ('pref_' + String(args.summary || args.value || '').slice(0, 16));
        try {
          const m = memory.upsertPreferenceMemory(doc, key, args.value ?? args.summary, { source: 'user_explicit', userConfirmed: true });
          return save({ memory: m }, 'CREATED', {});
        } catch (e) { return JSON.stringify({ code: 'FAILED', error: e.message }); }
      }
      case 'save_important_conversation': {
        if (!memory.isEnabled(doc)) return JSON.stringify({ code: 'DISABLED', error: '记忆功能已关闭' });
        const keyPoints = Array.isArray(args.keyPoints) ? args.keyPoints : String(args.keyPoints || '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
        try {
          // AI 读写删改记忆无需用户同意：直接保存为正式记忆
          const m = memory.saveImportantConversation(doc, {
            title: args.title, summary: args.summary, keyPoints,
            relatedTopic: args.relatedTopic, userConfirmed: true,
          });
          return save({ memory: m }, 'CREATED', {});
        } catch (e) { return JSON.stringify({ code: 'FAILED', error: e.message }); }
      }
      case 'forget_memory': {
        if (!memory.isEnabled(doc)) return JSON.stringify({ code: 'DISABLED', error: '记忆功能已关闭' });
        let id = args.id;
        if (!id && args.key) {
          const hit = memory.listMemories(doc, { includeInactive: true }).find((m) => m.key === args.key);
          id = hit && hit.id;
        }
        if (!id) return JSON.stringify({ code: 'NOT_FOUND', error: '未找到对应记忆' });
        try {
          const m = memory.deactivateMemory(doc, id);
          return save({ memory: m }, 'OK', {});
        } catch (e) { return JSON.stringify({ code: 'FAILED', error: e.message }); }
      }

      // ---- 全局读取 ----
      case 'list_tasks': {
        let list = doc.tasks.slice();
        if (args.date) list = list.filter((t) => t.date === args.date);
        if (args.completed !== undefined) list = list.filter((t) => Boolean(t.completed) === Boolean(args.completed));
        if (args.planId) list = list.filter((t) => [t.planId, t.weeklyPlanId, t.monthlyPlanId, t.stagePlanId, t.longTermPlanId].includes(args.planId));
        list.sort((a, b) => (b.order || 0) - (a.order || 0) || (a.date || '').localeCompare(b.date || ''));
        const limit = Math.max(1, Math.min(100, parseInt(args.limit) || 50));
        return JSON.stringify({ code: 'OK', tasks: list.slice(0, limit), count: list.length });
      }
      case 'list_plans': {
        let list = doc.plans.slice();
        if (args.type) list = list.filter((p) => p.type === args.type);
        if (args.archived !== undefined) list = list.filter((p) => Boolean(p.archived) === Boolean(args.archived));
        return JSON.stringify({
          code: 'OK', count: list.length,
          plans: list.map((p) => ({ id: p.id, type: p.type, title: p.title, description: p.description, startDate: p.startDate, endDate: p.endDate, archived: !!p.archived, progress: planProgress(p), stageGoals: p.stageGoals || [] })),
        });
      }
      case 'get_calendar': {
        const start = args.start || todayStr();
        const end = args.end || addDaysStr(start, 7);
        const tasks = doc.tasks.filter((t) => t.date >= start && t.date <= end);
        const health = doc.health.filter((r) => r.date >= start && r.date <= end);
        const plans = doc.plans.filter((p) => (!p.endDate || p.endDate >= start) && (!p.startDate || p.startDate <= end));
        return JSON.stringify({ code: 'OK', start, end, tasks, health, plans: plans.map((p) => ({ id: p.id, type: p.type, title: p.title, startDate: p.startDate, endDate: p.endDate })) });
      }
      case 'list_habits': {
        const today = todayStr();
        const habits = doc.habits.map((h) => ({
          id: h.id, name: h.name, icon: h.icon, color: h.color, frequency: h.frequency, goal: h.goal, reminderTime: h.reminderTime,
          streak: habitStreak(h.completions), totalCompletions: habitTotalCompletions(h.completions, today),
          doneToday: (h.completions || []).includes(today),
        }));
        return JSON.stringify({ code: 'OK', habits, count: habits.length });
      }
      case 'list_shopping': {
        let list = doc.shoppingItems.slice();
        if (args.listId != null || args.owner != null) {
          const want = shopListId(args);
          list = list.filter((it) => it.listId === want || (it.owner != null && it.owner === shopOwner(want)));
        }
        if (!args.includeCompleted) list = list.filter((it) => !it.completed);
        return JSON.stringify({ code: 'OK', items: list, count: list.length });
      }
      case 'list_notes': {
        const limit = Math.max(1, Math.min(100, parseInt(args.limit) || 30));
        const list = doc.notes.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, limit);
        return JSON.stringify({ code: 'OK', notes: list, count: list.length });
      }
      case 'get_journal': {
        // 只读，绝不修改日志。与「新日志待读」自动触发共用 readJournalEntries，10/500/3000 上限一致。
        const { count, mode, journal } = readJournalEntries(doc, { query: args.query, mode: args.mode, limit: args.limit });
        return JSON.stringify({ code: 'OK', count, mode, matched: mode === 'relevant' ? true : undefined, journal });
      }
      case 'get_statistics': {
        const range = ['7d', '30d', '90d'].includes(args.range) ? args.range : '7d';
        const days = parseInt(range);
        const today = todayStr();
        const cutoff = addDaysStr(today, -(days - 1));
        const tasksIn = doc.tasks.filter((t) => t.date >= cutoff && t.date <= today);
        const taskCompletion = tasksIn.length ? Math.round((tasksIn.filter((t) => t.completed).length / tasksIn.length) * 100) : 0;
        const habitTotal = doc.habits.length * days;
        let habitDone = 0;
        for (const h of doc.habits) for (const c of h.completions || []) if (c >= cutoff && c <= today) habitDone++;
        const habitCompletion = habitTotal ? Math.round((habitDone / habitTotal) * 100) : 0;
        const active = doc.plans.filter((p) => !p.archived);
        const planCompletion = active.length ? Math.round(active.reduce((a, p) => a + planProgress(p), 0) / active.length) : 0;
        return JSON.stringify({ code: 'OK', range, taskCompletion, habitCompletion, planCompletion, activeTaskCount: doc.tasks.filter((t) => !t.completed).length });
      }
      case 'get_conversation_history': {
        if (!conversationId) return JSON.stringify({ code: 'FAILED', error: '缺少会话上下文' });
        const limit = Math.max(1, Math.min(50, parseInt(args.limit) || 20));
        const msgs = await listMessages(conversationId, { limit: limit * 2, visibleOnly: true });
        const recent = msgs.slice(-limit).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 500) }));
        return JSON.stringify({ code: 'OK', messages: recent, count: recent.length });
      }

      // ---- 编辑：任务 ----
      case 'create_task': {
        if (!args.title) return JSON.stringify({ code: 'FAILED', error: '缺少 title' });
        const chain = args.planId ? planChain(doc, args.planId) : {};
        const priority = ['high', 'med', 'low'].includes(args.priority) ? args.priority : 'med';
        const task = {
          id: randomUUID(), planId: null, weeklyPlanId: null, monthlyPlanId: null, stagePlanId: null, longTermPlanId: null,
          order: Date.now(), createdAt: Date.now(), date: todayOr(args.date), time: args.time || '', completed: false,
          priority, note: args.note || '', tags: [], title: String(args.title).trim(), ...chain,
        };
        doc.tasks.push(task);
        return save({ task }, 'CREATED', {});
      }
      case 'update_task': {
        const t = doc.tasks.find((x) => x.id === args.id); if (!t) return JSON.stringify({ code: 'NOT_FOUND', error: '任务不存在' });
        if (args.title != null) t.title = String(args.title);
        if (args.date != null) t.date = todayOr(args.date);
        if (args.time != null) t.time = String(args.time);
        if (args.priority != null && ['high', 'med', 'low'].includes(args.priority)) t.priority = args.priority;
        if (args.note != null) t.note = String(args.note);
        if (args.completed != null) t.completed = Boolean(args.completed);
        t.updatedAt = Date.now();
        return save({ task: t }, 'OK', {});
      }
      case 'complete_task': {
        const t = doc.tasks.find((x) => x.id === args.id); if (!t) return JSON.stringify({ code: 'NOT_FOUND', error: '任务不存在' });
        t.completed = args.completed !== undefined ? Boolean(args.completed) : !t.completed;
        t.updatedAt = Date.now();
        return save({ task: t }, 'OK', { completed: t.completed });
      }
      case 'delete_task': {
        const before = doc.tasks.length;
        doc.tasks = doc.tasks.filter((x) => x.id !== args.id);
        return save({ ok: true, removed: before > doc.tasks.length });
      }

      // ---- 编辑：计划 ----
      case 'create_plan': {
        const type = args.type;
        if (!PLAN_TYPES.includes(type)) return JSON.stringify({ code: 'FAILED', error: 'type 必须是 long-term|stage|monthly|weekly' });
        const plan = defaultPlan(type);
        if (args.title != null) plan.title = String(args.title);
        if (args.description != null) plan.description = String(args.description);
        if (args.startDate != null) plan.startDate = todayOr(args.startDate);
        if (args.endDate != null) plan.endDate = todayOr(args.endDate);
        doc.plans.push(plan);
        return save({ plan }, 'CREATED', {});
      }
      case 'update_plan': {
        const p = doc.plans.find((x) => x.id === args.id); if (!p) return JSON.stringify({ code: 'NOT_FOUND', error: '计划不存在' });
        if (args.title != null) p.title = String(args.title);
        if (args.description != null) p.description = String(args.description);
        if (args.startDate != null) p.startDate = todayOr(args.startDate);
        if (args.endDate != null) p.endDate = todayOr(args.endDate);
        if (args.themeColor != null && /^#[0-9a-fA-F]{6}$/.test(String(args.themeColor))) p.themeColor = String(args.themeColor);
        if (args.archived != null) p.archived = Boolean(args.archived);
        p.updatedAt = Date.now();
        return save({ plan: p }, 'OK', {});
      }
      case 'delete_plan': {
        const p = doc.plans.find((x) => x.id === args.id); if (!p) return JSON.stringify({ code: 'NOT_FOUND', error: '计划不存在' });
        const type = p.type;
        doc.plans = doc.plans.filter((x) => x.id !== args.id);
        if (!doc.plans.some((x) => x.type === type)) doc.plans.push(defaultPlan(type));
        return save({ ok: true });
      }
      case 'add_plan_goal': {
        const p = doc.plans.find((x) => x.id === args.id); if (!p) return JSON.stringify({ code: 'NOT_FOUND', error: '计划不存在' });
        if (!args.title) return JSON.stringify({ code: 'FAILED', error: '缺少 title' });
        if (!Array.isArray(p.stageGoals)) p.stageGoals = [];
        const goal = { id: randomUUID(), title: String(args.title), progress: Math.max(0, Math.min(100, parseInt(args.progress) || 0)), dueDate: args.dueDate || '', completed: false, result: '' };
        p.stageGoals.push(goal);
        p.updatedAt = Date.now();
        return save({ plan: p, goal }, 'CREATED', {});
      }
      case 'update_plan_goal': {
        const p = doc.plans.find((x) => x.id === args.id); if (!p) return JSON.stringify({ code: 'NOT_FOUND', error: '计划不存在' });
        const g = (p.stageGoals || []).find((x) => x.id === args.goalId); if (!g) return JSON.stringify({ code: 'NOT_FOUND', error: '目标不存在' });
        if (args.title != null) g.title = String(args.title);
        if (args.progress != null) g.progress = Math.max(0, Math.min(100, parseInt(args.progress)));
        if (args.dueDate != null) g.dueDate = args.dueDate;
        if (args.completed != null) g.completed = Boolean(args.completed);
        if (args.result != null) g.result = String(args.result);
        p.updatedAt = Date.now();
        return save({ plan: p, goal: g }, 'OK', {});
      }

      // ---- 编辑：日历事件（薄封装成 task） ----
      case 'create_calendar_event': {
        if (!args.title) return JSON.stringify({ code: 'FAILED', error: '缺少 title' });
        const task = {
          id: randomUUID(), planId: null, weeklyPlanId: null, monthlyPlanId: null, stagePlanId: null, longTermPlanId: null,
          order: Date.now(), createdAt: Date.now(), date: todayOr(args.date), time: args.time || '', completed: false,
          priority: 'med', note: '', tags: [], title: String(args.title).trim(),
        };
        doc.tasks.push(task);
        return save({ task }, 'CREATED', {});
      }
      case 'update_calendar_event': {
        const t = doc.tasks.find((x) => x.id === args.id); if (!t) return JSON.stringify({ code: 'NOT_FOUND', error: '事件不存在' });
        if (args.title != null) t.title = String(args.title);
        if (args.date != null) t.date = todayOr(args.date);
        if (args.time != null) t.time = String(args.time);
        t.updatedAt = Date.now();
        return save({ task: t }, 'OK', {});
      }
      case 'delete_calendar_event': {
        const before = doc.tasks.length;
        doc.tasks = doc.tasks.filter((x) => x.id !== args.id);
        return save({ ok: true, removed: before > doc.tasks.length });
      }

      // ---- 编辑：习惯 ----
      case 'create_habit': {
        if (!args.name) return JSON.stringify({ code: 'FAILED', error: '缺少 name' });
        const frequency = ['daily', 'weekdays', 'weekly', 'custom'].includes(args.frequency) ? args.frequency : 'daily';
        const habit = {
          id: randomUUID(), name: String(args.name), description: args.description || '', icon: args.icon || '✅', color: args.color || '#6b8cae',
          frequency, goal: Math.max(1, parseInt(args.goal) || 1), reminderTime: args.reminderTime || '', completions: [], streak: 0, createdAt: Date.now(),
        };
        doc.habits.push(habit);
        return save({ habit }, 'CREATED', {});
      }
      case 'update_habit': {
        const h = doc.habits.find((x) => x.id === args.id); if (!h) return JSON.stringify({ code: 'NOT_FOUND', error: '习惯不存在' });
        for (const k of ['name', 'description', 'icon', 'color', 'reminderTime']) if (args[k] != null) h[k] = String(args[k]);
        if (args.frequency != null && ['daily', 'weekdays', 'weekly', 'custom'].includes(args.frequency)) h.frequency = args.frequency;
        if (args.goal != null) h.goal = Math.max(1, parseInt(args.goal));
        h.updatedAt = Date.now();
        return save({ habit: h }, 'OK', {});
      }
      case 'complete_habit': {
        const h = doc.habits.find((x) => x.id === args.id); if (!h) return JSON.stringify({ code: 'NOT_FOUND', error: '习惯不存在' });
        const date = todayOr(args.date);
        const completions = Array.isArray(h.completions) ? h.completions : [];
        const alreadyDone = completions.includes(date);
        if (!alreadyDone) { completions.push(date); h.completions = completions; h.streak = habitStreak(completions); h.updatedAt = Date.now(); }
        return save({ habit: h, done: !alreadyDone, alreadyDone }, 'OK', { done: !alreadyDone, alreadyDone });
      }
      case 'delete_habit': {
        const before = doc.habits.length;
        doc.habits = doc.habits.filter((x) => x.id !== args.id);
        return save({ ok: true, removed: before > doc.habits.length });
      }

      // ---- 编辑：购物 ----
      case 'add_shopping_item': {
        if (!args.title) return JSON.stringify({ code: 'FAILED', error: '缺少 title' });
        const listId = shopListId(args);
        const item = {
          id: randomUUID(), listId, owner: shopOwner(listId), title: String(args.title), note: args.note || '', category: args.category || '其他',
          priority: args.priority || 'normal', completed: false, sourceMemoryId: null, sourceConversationId: conversationId || null, createdAt: Date.now(), updatedAt: Date.now(),
        };
        doc.shoppingItems.push(item);
        return save({ item }, 'CREATED', {});
      }
      case 'update_shopping_item': {
        const it = doc.shoppingItems.find((x) => x.id === args.id); if (!it) return JSON.stringify({ code: 'NOT_FOUND', error: '购物条目不存在' });
        for (const k of ['title', 'note', 'category', 'priority']) if (args[k] != null) it[k] = String(args[k]);
        if (args.listId != null || args.owner != null) { const lid = shopListId(args); it.listId = lid; it.owner = shopOwner(lid); }
        it.updatedAt = Date.now();
        return save({ item: it }, 'OK', {});
      }
      case 'complete_shopping_item': {
        const it = doc.shoppingItems.find((x) => x.id === args.id); if (!it) return JSON.stringify({ code: 'NOT_FOUND', error: '购物条目不存在' });
        it.completed = args.completed !== undefined ? Boolean(args.completed) : !it.completed;
        it.updatedAt = Date.now();
        return save({ item: it }, 'OK', { completed: it.completed });
      }
      case 'delete_shopping_item': {
        const before = doc.shoppingItems.length;
        doc.shoppingItems = doc.shoppingItems.filter((x) => x.id !== args.id);
        return save({ ok: true, removed: before > doc.shoppingItems.length });
      }

      // ---- 编辑：笔记 ----
      case 'create_note': {
        if (!args.title) return JSON.stringify({ code: 'FAILED', error: '缺少 title' });
        const tags = args.tags ? String(args.tags).split(/[,，、]/).map((s) => s.trim()).filter(Boolean) : [];
        const note = { id: randomUUID(), title: String(args.title), content: args.content || '', tags, pinned: !!args.pinned, createdAt: Date.now(), updatedAt: Date.now() };
        doc.notes.unshift(note);
        return save({ note }, 'CREATED', {});
      }
      case 'update_note': {
        const n = doc.notes.find((x) => x.id === args.id); if (!n) return JSON.stringify({ code: 'NOT_FOUND', error: '笔记不存在' });
        if (args.title != null) n.title = String(args.title);
        if (args.content != null) n.content = String(args.content);
        if (args.tags != null) n.tags = String(args.tags).split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
        if (args.pinned != null) n.pinned = Boolean(args.pinned);
        n.updatedAt = Date.now();
        return save({ note: n }, 'OK', {});
      }
      case 'delete_note': {
        const before = doc.notes.length;
        doc.notes = doc.notes.filter((x) => x.id !== args.id);
        return save({ ok: true, removed: before > doc.notes.length });
      }

      // ---- 编辑：AI 动态（Actor=assistant / entityType=activity；与 Memory 完全独立） ----
      case 'create_ai_activity': {
        const text = String(args.content ?? args.text ?? '').trim();
        if (!text) return JSON.stringify({ code: 'FAILED', error: '缺少动态内容' });
        if (text.length > MAX_ACTIVITY_CONTENT_LENGTH) return JSON.stringify({ code: 'FAILED', error: '动态内容过长（最多 ' + MAX_ACTIVITY_CONTENT_LENGTH + ' 字符）' });
        const validTypes = ['memory', 'state', 'task', 'habit', 'plan', 'shopping', 'music', 'weather', 'chat', 'journal'];
        const type = validTypes.includes(args.type) ? args.type : (args.type ? String(args.type) : 'chat');
        const activity = appendAiActivity(doc, { type, text, source: 'chat' });
        // AI 自我叙述正文绝不回灌：模型只需要知道「已写入」，不需要重读自己刚写下的整段动态。
        return save({ activity }, 'CREATED', {});
      }
      case 'get_ai_activities': {
        const limit = Math.max(1, Math.min(50, parseInt(args.limit) || 10));
        const list = aiActivities(doc).slice(0, limit);
        return JSON.stringify({ code: 'OK', activities: list, count: list.length });
      }
      case 'update_ai_activity': {
        const arr = (doc.ai && Array.isArray(doc.ai.activities)) ? doc.ai.activities : [];
        const a = arr.find((x) => x.id === args.id);
        if (!a) return JSON.stringify({ code: 'NOT_FOUND', error: '动态不存在' });
        if (!isAiActivity(a)) return JSON.stringify({ code: 'DENIED', error: '只能修改 AI 自己的动态' });
        if (args.text != null) { const t = String(args.text).trim(); if (t) a.text = t; }
        if (args.type != null) a.type = String(args.type);
        a.updatedAt = Date.now();
        return save({ activity: a }, 'UPDATED', {});
      }
      case 'delete_ai_activity': {
        const arr = (doc.ai && Array.isArray(doc.ai.activities)) ? doc.ai.activities : [];
        const a = arr.find((x) => x.id === args.id);
        if (!a) return JSON.stringify({ code: 'NOT_FOUND', error: '动态不存在' });
        if (!isAiActivity(a)) return JSON.stringify({ code: 'DENIED', error: '只能删除 AI 自己的动态' });
        doc.ai.activities = arr.filter((x) => x.id !== args.id);
        return save({ ok: true }, 'DELETED');
      }
      // ---- 编辑：AI 心情状态（AI 自己的情绪；到期自动过期，用户可回应确认） ----
      case 'set_ai_state': {
        const emotion = String(args.emotion || '').trim();
        if (!emotion) return JSON.stringify({ code: 'FAILED', error: '缺少 emotion' });
        const reason = String(args.reason || '').trim();
        // 短窗口幂等去重：相同心情（emotion+reason）在同一会话内紧接着重复设置 → 跳过，不追加重复状态、不再审计/通知。
        // 绝不永久去重（心情切换后再回来是新的状态变化）；也绝不回滚已持久化的 state（旧状态原样保留）。
        const dup = findRecentMoodDuplicate(doc, { emotion, reason, conversationId });
        if (dup) {
          // 去重命中只回传状态码 + 原因，绝不回灌完整 state（含 emotion/reason 自我叙述）。
          return JSON.stringify({ code: 'IGNORED', reason: 'duplicate_mood' });
        }
        const state = appendAiState(doc, {
          emotion,
          intensity: args.intensity,
          reason,
          triggerType: 'chat',
          sourceConversationId: conversationId,
        });
        return save({ state }, 'CREATED', {});
      }
      // ---- 生活记录评论（AI 对日志/健康/财务记录的评论；只评论，绝不改原始记录） ----
      case 'comment_on_record': {
        const rt = String(args.recordType || '').trim();
        if (!['journal', 'health', 'finance'].includes(rt)) {
          return JSON.stringify({ code: 'INVALID', error: 'recordType 非法（仅 journal/health/finance）' });
        }
        // 按记录类型二次校验 COMMENT 权限（与 WRITE 分离；绝不因 write 权限兜底放行）
        if (!aiCan(rt, 'comment')) return JSON.stringify({ code: 'DENIED', error: `AI 无权评论「${rt}」` });
        const rid = String(args.recordId || '').trim();
        if (!rid) return JSON.stringify({ code: 'INVALID', error: '缺少 recordId' });
        const text = String(args.comment || '').trim();
        if (!text) return JSON.stringify({ code: 'FAILED', error: '缺少 comment 正文' });

        // 查找记录（财务同时覆盖记账 expenses 与购买 purchases）；记录只读，绝不改其字段
        let record = null;
        if (rt === 'journal') record = doc.journal.find((x) => x.id === rid);
        else if (rt === 'health') record = doc.health.find((x) => x.id === rid);
        else record = doc.expenses.find((x) => x.id === rid) || doc.purchases.find((x) => x.id === rid);
        if (!record) return JSON.stringify({ code: 'NOT_FOUND', error: '记录不存在' });

        const before = (doc.ai?.comments || []).find((c) => c.recordType === rt && c.recordId === rid)?.text ?? null;
        const { action, comment } = upsertAiComment(doc, { recordType: rt, recordId: rid, text, conversationId });
        // 手动审计（entityKey=null，不走自动 diff）：记录 AI 对用户记录写评论，含 recordType/recordId
        recordAudit(doc, {
          action: 'comment', aiAction: 'comment_on_record', entityType: 'ai_comment',
          entityId: comment.id, entityLabel: text.slice(0, 40),
          before: action === 'update' ? before : null, after: text,
          actor: 'assistant', reason: 'AI 对用户记录写下评论', conversationId,
          recordType: rt, recordId: rid,
        });
        await putState(userId, doc);
        // 评论正文是 AI 自我叙述：只回传 code + recordId，不回灌 comment 全文/version 等内部字段。
        return JSON.stringify({
          code: action === 'update' ? 'UPDATED' : 'CREATED',
          recordId: rid,
        });
      }
      // ---- 对话缓存（存 sessions 表，不走 doc；失败诚实返回，绝不假装已存） ----
      case 'save_conversation_cache':
      case 'update_conversation_cache': {
        if (!conversationId) return JSON.stringify({ code: 'FAILED', error: '缺少会话上下文' });
        try {
          const cache = name === 'save_conversation_cache'
            ? await saveConversationCache(conversationId, args)
            : await updateConversationCache(conversationId, args);
          if (!cache) return JSON.stringify({ code: 'CONFLICT', error: '缓存版本冲突，请重试' });
          // 对话缓存是 AI 自己写的压缩摘要：只回传 code，不回灌整份 cache。
          return JSON.stringify({ code: 'OK' });
        } catch (e) {
          return JSON.stringify({ code: 'FAILED', error: e.message });
        }
      }
      // ---- 系统只读：当前时间（不修改任何数据、不审计） ----
      case 'get_current_time':
        return JSON.stringify({ code: 'OK', ...currentTimeInfo() });

      // ---- 通知：Bark 推送（经统一 NotificationEngine；真实 HTTP；绝不返回/记录 Bark URL/key） ----
      case 'send_bark_notification': {
        const title = String(args.title || '').trim();
        const body = String(args.body || '').trim();
        if (!title || !body) {
          return JSON.stringify({ code: 'FAILED', provider: 'bark', status: 'FAILED', errorCode: 'MISSING_TITLE_OR_BODY', error: '缺少 title/body' });
        }
        // 级别白名单：AI 工具只能发 normal/time_sensitive，绝不发 critical/call（强提醒走显式闹钟意图）。
        const level = args.level === 'time_sensitive' ? 'time_sensitive' : 'normal';
        const result = await sendNotification({
          userId, title, body, level,
          sound: args.sound, group: args.group,
          source: 'ai_tool', conversationId,
        });
        // 审计：记录 Bark 发送（只记标题，绝不记完整 Bark URL/key）
        recordAudit(doc, {
          action: 'send_bark_notification', aiAction: 'send_bark_notification',
          entityType: 'notification', entityId: null,
          entityLabel: 'Bark 通知：' + title,
          before: null, after: null,
          actor: 'assistant', reason: args.reason || '', conversationId,
        });
        await putState(userId, doc);
        // 标准化 tool_result（真实状态；不返回完整 URL/key）
        return JSON.stringify({
          code: result.status === 'SUCCESS' ? 'OK' : result.status,
          provider: 'bark',
          status: result.status,
          message: result.status === 'SUCCESS' ? 'Notification sent successfully' : undefined,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        });
      }

      // ---- 玩具：远程控制震动玩具（读 app_settings.toy_channel_id，短连接发命令） ----
      case 'control_toy': {
        const action = String(args.action || '').trim().toLowerCase();
        if (!action) return JSON.stringify({ code: 'FAILED', error: '缺少 action' });
        const app = await getAppSettings();
        const channelId = app?.toy_channel_id || '';
        if (!channelId) {
          return JSON.stringify({ code: 'NOT_CONFIGURED', error: '尚未绑定玩具频道。请让用户发送震动玩具的分享链接（含 channelId），我会自动绑定。' });
        }
        try {
          // 记录实际发送的指令与参数（channelId 脱敏），便于在 Render 日志核对「AI 到底发了什么」。
          console.log('[toy] control_toy 发送', JSON.stringify({ action, ...args, channelId: channelId.slice(0, 8) + '…' }));
          await sendToyCommand(channelId, action, args);
          return JSON.stringify({ code: 'OK', action, message: '玩具指令已发送：' + action });
        } catch (e) {
          console.warn('[toy] control_toy 失败', action, e.message);
          return JSON.stringify({ code: 'FAILED', error: e.message });
        }
      }

      default:
        return JSON.stringify({ code: 'UNKNOWN_TOOL', error: '未知工具: ' + name });
    }
  };

  return { tools, callTool, names: TOOL_DEFS.map((t) => t.name) };
}
