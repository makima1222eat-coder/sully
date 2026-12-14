/**
 * 【心声】(Inner Voice) prompt builder.
 *
 * Teaches the model to open each reply with exactly one `[心声]` line — the
 * character's internal monologue that the other person cannot "hear".
 * The line is extracted by applyAssistantPostProcessing into
 * metadata.innerVoice on the first bubble of the turn (never persisted as
 * message content), so it is invisible to the next round's context and to
 * every downstream model that reads message content (summaries, memory, …).
 *
 * Kept in its own file mirroring thinkingChainPrompt.ts so the chat flow and
 * any future consumers share one source of truth.
 */
export function buildInnerVoicePrompt(charName: string): string {
    return `### 【心声】 Inner Voice

[心声] is a glimpse of ${charName}'s private thoughts at this moment, unheard by the other person.

Begin each ordinary reply with exactly one line:
[心声] your private thought here

Use the words that occur to you privately, before you'd bother making them clear to anyone else. A fleeting reaction, an association, or half a thought is enough.

Your attention can fall on something they said, your surroundings, or something already on your mind. You
have no special insight into yourself. A feeling can exist without a name or an explanation.

Your private thought and your messages may coincide, overlap, or go in different directions. Neither contrast
nor hidden tenderness is required.

Keep it brief. Leave out commentary on your character, analysis of the other person's needs, and plans for
how to reply.

Then send what you actually feel like sending. The thought needs no follow-up and carries no obligation
to surface in the conversation.

The other person cannot hear your inner voice. Never treat it as something you have told them.

For [[ACTION:SILENT]], output the command alone.`;
}
