import type { Message } from '@mcp-abap-adt/llm-agent';

/** Static guidance shared by planner and worker system prompts. */
export const REQUEST_TIME_GUIDANCE =
  'The context gives the time the request started. Use it for dates and as a rough "now". You may compute calendar dates and differences between dates (days until or since a date). It is not a precise clock: do not infer the exact current time or seconds or minutes elapsed since the request started. Never invent dates; when the current date is needed, use this one.';

/** Format the existing request timestamp to minute precision in a deployment zone. */
export function formatRequestTime(openedAt: number, timeZone = 'UTC'): string {
  return `[request time] ${formatTimestamp(openedAt, timeZone)}`;
}

/** Shared minute-precision timestamp format for request and history times. */
export function formatTimestamp(timestamp: number, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  });
  const parts = formatter.formatToParts(timestamp);
  const part = (type: Intl.DateTimeFormatPartTypes): string => {
    const value = parts.find((entry) => entry.type === type)?.value;
    if (value === undefined)
      throw new Error(`Missing request time part: ${type}`);
    return value;
  };
  const offset = part('timeZoneName').replace('GMT', '') || '+00:00';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')} ${offset} (${timeZone})`;
}

/** Validate the deployment zone before loading session state. */
export function validateTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
  } catch (cause) {
    throw new RangeError(
      `timeZone must be a valid time zone; received ${JSON.stringify(timeZone)}`,
      { cause },
    );
  }
}

/** Add static guidance and optional request time without changing caller messages. */
export function withRequestTime(
  input: Message[],
  requestStartedAt?: number,
  timeZone = 'UTC',
  fallbackText = '',
): Message[] {
  const messages = [...input];
  const systemIndex = messages.findIndex(
    (message) => message.role === 'system',
  );
  if (systemIndex < 0) {
    messages.unshift({ role: 'system', content: REQUEST_TIME_GUIDANCE });
  } else if (!messages[systemIndex].content?.includes(REQUEST_TIME_GUIDANCE)) {
    messages[systemIndex] = {
      ...messages[systemIndex],
      content: `${messages[systemIndex].content ?? ''}\n\n${REQUEST_TIME_GUIDANCE}`,
    };
  }
  if (requestStartedAt !== undefined) {
    const line = formatRequestTime(requestStartedAt, timeZone);
    let index = messages.length - 1;
    while (index >= 0 && messages[index].role !== 'user') index--;
    if (index >= 0) {
      messages[index] = {
        ...messages[index],
        content: `${line}\n\n${messages[index].content ?? ''}`,
      };
    } else {
      messages.push({ role: 'user', content: `${line}\n\n${fallbackText}` });
    }
  }
  return messages;
}
