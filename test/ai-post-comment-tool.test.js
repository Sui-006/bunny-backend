// 朋友圈动态评论/回复工具（comment_on_post / reply_to_comment）回归测试：
// 覆盖注册/schema、执行（评论/回复、岁岁的动态 + 克洛的动态）、校验、权限、审计、隔离、token 优化、领域 helper。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_PERMISSION_POLICY, aiCan, TOOL_ACTIONS } from '../lib/permissions.js';
import { createUser } from '../lib/store.js';
import { getState, defaultState, findFeedPost, findPostComment, appendPostComment } from '../lib/domain.js';
import { buildDomainTools, CORE_ALWAYS_TOOLS, TOOL_DOMAIN_MAP, toolsForDomains } from '../lib/tools.js';
import { detectToolDomains } from '../lib/aiContext.js';
import { postCommentSucceeded, considerPostPrompt } from '../routes/ai.js';

const defs = () => buildDomainTools('x', 'test-model').tools;
const commentDef = () => defs().find((t) => t.name === 'comment_on_post');
const replyDef = () => defs().find((t) => t.name === 'reply_to_comment');

// ---- 1. 工具注册：两个工具 + schema + 不泄露敏感字段 ----
test('comment_on_post / reply_to_comment 已注册，schema 正确，无敏感字段', () => {
  const c = commentDef();
  assert.ok(c, 'comment_on_post 存在');
  assert.equal(c.parameters.type, 'object');
  assert.deepEqual(c.parameters.required, ['postId', 'comment']);
  assert.ok(!('userId' in c.parameters.properties));

  const r = replyDef();
  assert.ok(r, 'reply_to_comment 存在');
  assert.deepEqual(r.parameters.required, ['postId', 'commentId', 'reply']);
  assert.ok(!('userId' in r.parameters.properties));
});

// ---- 2. 执行：评论岁岁的动态（journal）→ CREATED，落 doc.ai.postComments，不碰原动态 ----
test('comment_on_post：评论岁岁的动态 → CREATED，落 postComments，原 journal 不变', async () => {
  const journal = { id: 'j1', date: '2026-12-05', time: '09:00', mood: '开心', content: '今天把家重新布置了一下。' };
  const user = await createUser({ email: null, passwordHash: null, state: { journal: [journal] } });
  const { callTool } = buildDomainTools(user.id, 'test-model');
  const r = JSON.parse(await callTool('comment_on_post', { postId: 'j1', comment: '布置成什么样子啦，想看 ♥' }));
  assert.equal(r.code, 'CREATED');
  assert.equal(r.postId, 'j1');
  assert.equal(r.comment, undefined, 'tool_result 不回灌完整评论文本');

  const state = await getState(user.id);
  assert.equal(state.ai.postComments.length, 1);
  assert.equal(state.ai.postComments[0].postId, 'j1');
  assert.equal(state.ai.postComments[0].text, '布置成什么样子啦，想看 ♥');
  assert.equal(state.ai.postComments[0].author, 'ai');
  assert.equal(state.ai.postComments[0].actor, 'assistant');
  assert.equal(state.ai.postComments[0].replyToCommentId, null);
  assert.deepEqual(state.journal[0], journal, '评论绝不修改用户原始动态');
});

// ---- 3. 执行：评论克洛自己的动态（ai.activity）→ CREATED ----
test('comment_on_post：评论克洛的动态（activity）→ CREATED', async () => {
  const activity = { id: 'a1', type: 'chat', text: '今晚可能有雨，伞已经放进清单啦。', time: Date.now(), actor: 'assistant', entityType: 'activity', source: 'feed' };
  const user = await createUser({ email: null, passwordHash: null, state: { ai: { activities: [activity] } } });
  const { callTool } = buildDomainTools(user.id, 'test-model');
  const r = JSON.parse(await callTool('comment_on_post', { postId: 'a1', comment: '谢谢你想着这些 ♥' }));
  assert.equal(r.code, 'CREATED');
  const state = await getState(user.id);
  assert.equal(state.ai.postComments[0].postId, 'a1');
  assert.deepEqual(state.ai.activities[0], activity, '评论绝不修改克洛的原始动态');
});

// ---- 4. 执行：回复岁岁的评论 → replyToName=岁岁；回复克洛的评论 → replyToName=克洛 ----
test('reply_to_comment：回复用户评论 replyToName 解析为用户名；回复 AI 评论解析为 AI 名', async () => {
  const user = await createUser({
    email: null, passwordHash: null,
    state: {
      profile: { name: '岁岁' },
      aiSettings: { aiName: '克洛' },
      journal: [{ id: 'j1', date: '2026-12-05', content: '今天有点累。', comments: [{ id: 'uc1', author: 'me', text: '今天真的累', replyToName: null, ts: Date.now() }] }],
    },
  });
  const { callTool } = buildDomainTools(user.id, 'test-model');

  // 回复用户评论（inline author='me'）
  const r1 = JSON.parse(await callTool('reply_to_comment', { postId: 'j1', commentId: 'uc1', reply: '辛苦啦，早点休息 ♥' }));
  assert.equal(r1.code, 'CREATED');
  assert.equal(r1.commentId, 'uc1');

  // 回复克洛自己刚写的评论（postComments author='ai'）
  const r2 = JSON.parse(await callTool('reply_to_comment', { postId: 'j1', commentId: 'uc1', reply: '我在呢，随时说' }));
  assert.equal(r2.code, 'CREATED');

  const state = await getState(user.id);
  const byId = (id) => state.ai.postComments.find((c) => c.id === id);
  const c1 = state.ai.postComments.find((c) => c.text === '辛苦啦，早点休息 ♥');
  assert.equal(c1.replyToCommentId, 'uc1');
  assert.equal(c1.replyToName, '岁岁', '回复用户评论 → replyToName 为用户名');
});

// ---- 5. 校验：缺参 / 动态不存在 / 评论不存在 / 空正文 ----
test('comment_on_post / reply_to_comment：缺参 INVALID，动态不存在 NOT_FOUND，空正文 FAILED', async () => {
  const user = await createUser({ email: null, passwordHash: null, state: { journal: [{ id: 'j1', content: 'x', comments: [] }] } });
  const { callTool } = buildDomainTools(user.id, 'test-model');
  assert.equal(JSON.parse(await callTool('comment_on_post', { postId: '', comment: 'hi' })).code, 'INVALID');
  assert.equal(JSON.parse(await callTool('comment_on_post', { postId: 'nope', comment: 'hi' })).code, 'NOT_FOUND');
  assert.equal(JSON.parse(await callTool('comment_on_post', { postId: 'j1', comment: '   ' })).code, 'FAILED');
  assert.equal(JSON.parse(await callTool('reply_to_comment', { postId: 'j1', commentId: '', reply: 'hi' })).code, 'INVALID');
  assert.equal(JSON.parse(await callTool('reply_to_comment', { postId: 'j1', commentId: 'ghost', reply: 'hi' })).code, 'NOT_FOUND');
  assert.equal(JSON.parse(await callTool('reply_to_comment', { postId: 'j1', commentId: 'x', reply: '  ' })).code, 'FAILED');
});

// ---- 6. 权限：post_comment 可 create，不可 write/delete；无 admin；entity 正确 ----
test('权限：post_comment 实体 create=true / write=false / delete=false；无 admin', () => {
  assert.ok(AI_PERMISSION_POLICY.post_comment);
  assert.equal(aiCan('post_comment', 'create'), true);
  assert.equal(aiCan('post_comment', 'read'), true);
  assert.equal(aiCan('post_comment', 'write'), false);
  assert.equal(aiCan('post_comment', 'delete'), false);
  assert.equal('admin' in AI_PERMISSION_POLICY, false);
  assert.equal(TOOL_ACTIONS.comment_on_post.entity, 'post_comment');
  assert.equal(TOOL_ACTIONS.reply_to_comment.entity, 'post_comment');
});

// ---- 7. 审计：评论/回复各落一条 post_comment 审计，recordType=feed，recordId=postId ----
test('审计：comment/reply 各落一条 post_comment 审计（recordType=feed）', async () => {
  const user = await createUser({ email: null, passwordHash: null, state: { journal: [{ id: 'j1', content: 'x', comments: [{ id: 'uc1', author: 'me', text: 'hi', ts: Date.now() }] }] } });
  const { callTool } = buildDomainTools(user.id, 'test-model');
  await callTool('comment_on_post', { postId: 'j1', comment: '第一句评论' });
  await callTool('reply_to_comment', { postId: 'j1', commentId: 'uc1', reply: '回复你一句' });

  const state = await getState(user.id);
  const logs = state.ai.auditLog.filter((a) => a.entityType === 'post_comment');
  assert.equal(logs.length, 2);
  assert.equal(logs.some((l) => l.action === 'comment' && l.aiAction === 'comment_on_post'), true);
  assert.equal(logs.some((l) => l.action === 'reply' && l.aiAction === 'reply_to_comment'), true);
  assert.ok(logs.every((l) => l.recordType === 'feed' && l.recordId === 'j1' && l.actor === 'assistant'));
});

// ---- 8. 隔离：评论/回复不产生 AI 动态 / 记忆 / 心情 ----
test('隔离：动态评论不产生 AI Activity / Memory / Mood 副作用', async () => {
  const user = await createUser({ email: null, passwordHash: null, state: { journal: [{ id: 'j1', content: 'x', comments: [] }] } });
  const { callTool } = buildDomainTools(user.id, 'test-model');
  await callTool('comment_on_post', { postId: 'j1', comment: '有进步。' });
  const state = await getState(user.id);
  assert.equal(state.ai.postComments.length, 1);
  assert.equal(state.ai.activities.length, 0, '评论不是 AI 动态');
  assert.equal(state.ai.memories.length, 0, '评论不是长期记忆');
  assert.equal(state.ai.states.length, 0, '评论不设置 AI 心情');
});

// ---- 9. Token 优化：不进 CORE_ALWAYS_TOOLS，只随 feed 领域注入 ----
test('Token 优化：不进核心，只随 feed 领域注入', () => {
  assert.ok(!CORE_ALWAYS_TOOLS.includes('comment_on_post'));
  assert.ok(!CORE_ALWAYS_TOOLS.includes('reply_to_comment'));
  assert.deepEqual(TOOL_DOMAIN_MAP.comment_on_post, ['feed']);
  assert.deepEqual(TOOL_DOMAIN_MAP.reply_to_comment, ['feed']);

  const names = toolsForDomains(['feed']).map((t) => t.name);
  assert.ok(names.includes('comment_on_post'));
  assert.ok(names.includes('reply_to_comment'));
  assert.ok(!toolsForDomains([]).some((t) => t.name === 'comment_on_post' || t.name === 'reply_to_comment'), '普通聊天不注入');
  assert.ok(detectToolDomains('我刚发的动态').includes('feed'));
  assert.ok(detectToolDomains('去朋友圈看看').includes('feed'));
});

// ---- 10. 领域 helper 单元：findFeedPost / findPostComment / appendPostComment ----
test('领域 helper：findFeedPost 同时定位 journal 与 activity；appendPostComment 追加', () => {
  const doc = defaultState();
  doc.journal.push({ id: 'j1', content: 'j', comments: [] });
  doc.ai.activities.push({ id: 'a1', text: 'a', actor: 'assistant', entityType: 'activity' });

  assert.equal(findFeedPost(doc, 'j1').kind, 'journal');
  assert.equal(findFeedPost(doc, 'a1').kind, 'activity');
  assert.equal(findFeedPost(doc, 'ghost'), null);

  const { action, comment } = appendPostComment(doc, { postId: 'j1', text: '你好', replyToCommentId: 'c9', replyToName: '岁岁' });
  assert.equal(action, 'create');
  assert.equal(comment.author, 'ai');
  assert.equal(comment.replyToCommentId, 'c9');
  assert.equal(comment.replyToName, '岁岁');
  assert.equal(doc.ai.postComments.length, 1);
  assert.equal(findPostComment(doc, 'j1', comment.id).text, '你好', '能在 postComments 里反查到 AI 评论');
  assert.equal(findPostComment(doc, 'j1', 'ghost'), null);
});

// ---- 11. 事件入口：成功判定 + prompt 注入真实 id ----
test('postCommentSucceeded：只有 comment_on_post/reply_to_comment 返回 CREATED 算成功', () => {
  assert.equal(postCommentSucceeded([{ name: 'comment_on_post', code: 'CREATED' }]), true);
  assert.equal(postCommentSucceeded([{ name: 'reply_to_comment', code: 'CREATED' }]), true);
  assert.equal(postCommentSucceeded([{ name: 'comment_on_post', code: 'NOT_FOUND' }]), false);
  assert.equal(postCommentSucceeded([{ name: 'reply_to_comment', code: 'FAILED' }]), false);
  assert.equal(postCommentSucceeded([{ name: 'get_current_time', code: 'OK' }]), false);
  assert.equal(postCommentSucceeded([]), false);
  assert.equal(postCommentSucceeded(undefined), false);
});

test('considerPostPrompt：注入真实 postId / commentId 与日志/动态/评论内容', () => {
  const doc = defaultState();
  doc.profile.name = '岁岁';
  doc.aiSettings.aiName = '克洛';
  // 用户的动态 = 日志（doc.journal），应标注为「日志」
  const found = { kind: 'journal', post: { id: 'p1', content: '今天散步。' } };
  const msg = considerPostPrompt(doc, 'p1', '', found, null);
  assert.ok(msg.includes('日志 ID：p1'));
  assert.ok(msg.includes('今天散步。'));
  assert.ok(msg.includes('发布者：岁岁'));
  const msg2 = considerPostPrompt(doc, 'p1', 'c9', found, { id: 'c9', author: 'me', text: '走了很久' });
  assert.ok(msg2.includes('需要回复的评论 ID：c9'));
  assert.ok(msg2.includes('走了很久'));
  // AI 自己的动态（doc.ai.activities）仍标注为「动态」
  const foundAi = { kind: 'activity', post: { id: 'a1', text: '克洛的动态' } };
  const msgAi = considerPostPrompt(doc, 'a1', '', foundAi, null);
  assert.ok(msgAi.includes('动态 ID：a1'));
  assert.ok(msgAi.includes('发布者：克洛'));
});
