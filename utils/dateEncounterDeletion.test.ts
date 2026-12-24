import { expect, it } from 'vitest';
import type { CharacterProfile } from '../types';
import { DB } from './db';

it('整场删除同时清理总结，混入其他场次时整笔回滚', async () => {
    const charId = 'date-delete-test';
    const notes = { a: { summary: 'A', shareOnline: true }, b: { summary: 'B' } };
    await DB.saveCharacter({ id: charId, name: '测试', dateEncounterNotes: notes } as CharacterProfile);
    const save = (dateEncounterId: string) => DB.saveMessage({
        charId, role: 'assistant', type: 'text', content: '正文', metadata: { source: 'date', dateEncounterId },
    });
    const a = await save('a'), b = await save('b');
    const target = { charId, noteId: 'a', storedId: 'a' };
    await expect(DB.deleteMessages([a, b], target)).rejects.toThrow('归属已变化');
    expect((await DB.getCharacter(charId))?.dateEncounterNotes).toEqual(notes);
    expect(await DB.getMessageById(a)).toBeTruthy();
    await DB.deleteMessages([a], target);
    expect(await DB.getMessageById(a)).toBeFalsy();
    expect(await DB.getMessageById(b)).toBeTruthy();
    expect((await DB.getCharacter(charId))?.dateEncounterNotes).toEqual({ b: notes.b });
});
