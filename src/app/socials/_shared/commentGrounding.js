export function buildCommentRoleGrounding({ kind = 'comment', postOwner = '', commenter = '', commentText = '' } = {}) {
  const owner = String(postOwner || 'author').replace(/^@+/, '').trim() || 'author';
  const who = String(commenter || 'unknown').replace(/^@+/, '').trim() || 'unknown';
  const text = String(commentText || '').replace(/\s+/g, ' ').trim().slice(0, 240);

  if (kind === 'reply') {
    return [
      'ROLE GROUNDING (engine, non-overridable):',
      `- You are an outside viewer replying publicly under @${owner}'s post.`,
      `- You are replying to @${who}'s comment, but that comment may be addressed to @${owner} or someone else in the thread - not to you.`,
      '- Do not answer as if the comment was directed at you unless it explicitly addresses you.',
      '- When the comment is directed at the post creator/another person, respond as a third-party observer (natural third-person phrasing where appropriate, e.g. "she/he/they probably..." only when clear; otherwise keep it neutral).',
      '- Do not claim you are the post creator, and do not claim you had the creator\'s experience.',
      text ? `- Comment being replied to (observed): "${text}"` : '- Comment being replied to: (not provided)',
    ].join('\n');
  }

  return [
    'ROLE GROUNDING (engine, non-overridable):',
    `- You are an outside viewer commenting publicly on @${owner}'s post.`,
    '- You are not the post author and not the subject of the post unless clearly stated in observed data.',
    '- Speak as a third-party viewer reacting to the post; be specific and natural.',
  ].join('\n');
}

export function buildTimeGrounding(postDateLine = '') {
  const line = String(postDateLine || '').trim();
  if (!line) return 'TIME GROUNDING: Post date unknown (do not assume recency).';
  return `TIME GROUNDING: ${line} Use post age for time-sensitive wording; do not talk about old posts as if they just happened.`;
}
