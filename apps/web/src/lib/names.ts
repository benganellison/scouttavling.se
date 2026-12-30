/** First name only — enough for audit lines and keeps screens short. */
export const firstName = (name: string | null | undefined) => (name ?? '').split(' ')[0] || 'okänd';

/** Somebody who did something as station lead. */
export const asLead = (name: string) => `${name} (kontrollansvarig)`;
/** The name a phone joins with: it can't claim by itself what asLead says. */
export const withoutLeadMark = (name: string) => name.replace(/(\s*\(\s*kontrollansvarig\s*\))+\s*$/i, '');
