import { describe, expect, it } from 'vitest';

import type { Anticipation, MemoryNode } from './types';
import { getLatestRecallReceipt } from './recallReceipts';
import { EventBoxDB, MemoryNodeDB } from './db';
import { expandAndFormat } from './formatter';

// 便利贴不占召回名额、每轮全量注入，置顶最长 30 天；窗台期盼里的 anchor 更是长期挂着。
// 两处以前都是裸注入——只把事情摆出来，没说该怎么对待它。结果就是角色一旦记下一件事，
// 之后每段结尾都在追问进展、催对方快去办。
//
// 同仓库里 Notion 笔记块（chatPrompts 的「不要每次都提」）和用药提醒（lifeRecords 的
// 「别反复催」）早就配了同类措辞，这两处补齐后别再退回去。

const charId = 'char-pinned-restraint';

const pinnedNode = (id: string, content: string): MemoryNode => ({
    id,
    charId,
    content,
    room: 'user_room',
    tags: [],
    importance: 6,
    mood: 'neutral',
    embedded: true,
    createdAt: Date.now() - 24 * 60 * 60 * 1000,
    lastAccessedAt: Date.now(),
    accessCount: 0,
    eventBoxId: null,
    pinnedUntil: Date.now() + 3 * 24 * 60 * 60 * 1000,
});

const anticipation = (id: string, content: string, status: Anticipation['status']): Anticipation => ({
    id,
    charId,
    content,
    status,
    createdAt: Date.now() - 24 * 60 * 60 * 1000,
} as Anticipation);

describe('便利贴与窗台期盼的分寸措辞', () => {
    it('便利贴摆出来的同时说清「记着不等于要一直说」', async () => {
        await MemoryNodeDB.save(pinnedNode('pin-1', '小明后天要考试'));
        const out = await expandAndFormat([], charId, [], '小明');

        expect(out).toContain('Pinned Notes (important near-term matters)');
        expect(out).toContain('小明后天要考试');
        // 对症的三件事：别每轮都说、别追问进展、别替对方安排时间
        expect(out).toContain('Keeping something in mind does not mean saying it constantly');
        expect(out).toContain("Don't chase progress on the same matter every chat");
        expect(out).toContain("don't schedule when they should get around to it");
    });

    it('窗台期盼同样带分寸，别被当成待办清单', async () => {
        const out = await expandAndFormat(
            [], charId, [anticipation('ant-1', '想一起去看海', 'active')], '小明',
        );

        expect(out).toContain('Windowsill Hopes');
        expect(out).toContain('想一起去看海');
        expect(out).toContain('not a to-do list');
        expect(out).toContain('no need to bring them up every time');
    });

    it('没有便利贴也没有期盼时，这两句都不该凭空出现', async () => {
        const out = await expandAndFormat([], 'char-empty-restraint', [], '小明');
        expect(out).toBe('');
    });

    it('omitDates=true 时隐去便利贴、独立记忆与事件盒的现实日期和剩余天数标注', async () => {
        const noDateCharId = 'char-omit-dates';
        const createdAt = new Date('2026-10-20T12:00:00Z').getTime();
        await MemoryNodeDB.save({
            ...pinnedNode('pin-nodate', '明天去车站接人'),
            charId: noDateCharId,
            createdAt,
        });
        const standalone: MemoryNode = {
            ...pinnedNode('mem-standalone', '昨晚在天台吹风'),
            charId: noDateCharId,
            createdAt,
            pinnedUntil: undefined,
        };
        const summaryNode: MemoryNode = {
            ...standalone,
            id: 'mem-box-summary',
            content: '两人在雨夜车站初次相遇',
            eventBoxId: 'box-nodate',
        };
        const liveNode: MemoryNode = {
            ...standalone,
            id: 'mem-box-live',
            content: '今天把借来的伞还给了对方',
            eventBoxId: 'box-nodate',
        };
        await MemoryNodeDB.save(standalone);
        await MemoryNodeDB.save(summaryNode);
        await MemoryNodeDB.save(liveNode);
        await EventBoxDB.save({
            id: 'box-nodate',
            charId: noDateCharId,
            name: '雨夜车站',
            tags: ['雨夜'],
            summaryNodeId: summaryNode.id,
            liveMemoryIds: [liveNode.id],
            archivedMemoryIds: [],
            compressionCount: 1,
            createdAt,
            updatedAt: createdAt,
        });

        const out = await expandAndFormat(
            [
                { node: standalone, finalScore: 0.9, similarity: 0.9, bm25Score: 0, roomScore: 0.9 },
                { node: liveNode, finalScore: 0.85, similarity: 0.85, bm25Score: 0, roomScore: 0.85 },
            ],
            noDateCharId,
            [],
            '小明',
            15,
            { omitDates: true, currentUserText: '从头讲讲' },
        );

        expect(out).toContain('明天去车站接人');
        expect(out).toContain('昨晚在天台吹风');
        expect(out).toContain('两人在雨夜车站初次相遇');
        expect(out).toContain('今天把借来的伞还给了对方');
        expect(out).not.toContain('2026年');
        expect(out).not.toContain('对应日期');
        expect(out).not.toContain('剩余');
    });
});

it('cools recent recalls and shows archive dates only for an explicit time question', async () => {
    const id = 'char-cooldown';
    const node = { ...pinnedNode('cooldown', '一起看海'), charId: id, pinnedUntil: undefined };
    const results = [{ node, finalScore: 1, similarity: 1, bm25Score: 1, roomScore: 1 }];
    const render = (text: string, aware = true) => expandAndFormat(results, id, [], undefined, 15, { currentUserText: text, timeAware: aware });
    const first = await render('聊聊大海');
    expect(first).toContain(node.content);
    expect(first).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(await render('海真好看')).toBe('');
    expect(await render('还记得那次吗')).toContain(node.content);
    expect(await render('那是哪天')).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(await render('那是哪天', false)).not.toMatch(/\d{4}-\d{2}-\d{2}/);
});


it('selects the ninth fragment for a detail request and receipts match the selected content', async () => {
    const id = 'box-selection';
    const nodes = Array.from({ length: 10 }, (_, i) => ({
        ...pinnedNode('fragment-' + i, 'fragment text #' + i), charId: id,
        pinnedUntil: undefined, createdAt: i + 1, eventBoxId: id,
    }));
    const summary = { ...nodes[0], id: 'overview', content: 'shared overview' };
    for (const node of [...nodes, summary]) await MemoryNodeDB.save(node);
    await EventBoxDB.save({ id, charId: id, name: 'Trip', tags: [], summaryNodeId: summary.id,
        liveMemoryIds: nodes.map(n => n.id), archivedMemoryIds: [], compressionCount: 1,
        createdAt: 1, updatedAt: 10, lastCompressedAt: 10 });
    const hit = { node: nodes[8], finalScore: 1, similarity: 1, bm25Score: 1, roomScore: 1 };
    const render = (query: string) => expandAndFormat([hit], id, [], undefined, 15, { currentUserText: query });
    expect(await render('出去走走')).toContain(summary.content);
    expect(getLatestRecallReceipt(id)?.ids).toEqual([summary.id]);
    expect(await render('那天几点到')).toContain(nodes[8].content);
    expect(getLatestRecallReceipt(id)?.ids).toEqual([nodes[8].id]);
    const recap = await render('从头讲讲');
    expect(recap).toContain(summary.content);
    expect(recap.indexOf(nodes[0].content)).toBeLessThan(recap.indexOf(nodes[8].content));
    const oversized = { ...hit, node: { ...nodes[1], eventBoxId: null, content: 'x'.repeat(3201) } };
    const limited = await expandAndFormat([oversized, hit], id, [], undefined, 15, { currentUserText: '那次' });
    expect(limited).toContain(nodes[8].content);
    expect(limited).not.toContain(oversized.node.content);
    expect(getLatestRecallReceipt(id)?.ids).toEqual([nodes[8].id]);
});
