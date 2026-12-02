/**
 * COMMUNITY-ACTIVITY-BE (203-D62, #203-E124): the Activity feed's query, body and answers. Commit 1 shell: the
 * names the tests import, with no behaviour yet (the build commits fill them).
 */
import { z } from 'zod';

export const ACTIVITY_FILTERS = ['all', 'mentions', 'replies'] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];
export const ACTIVITY_KINDS = ['mention', 'reply', 'announcement'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export const ACTIVITY_PAGE_DEFAULT = 0;

export const ActivityPageSchema = z.unknown();
export type ActivityPage = {
  filter: ActivityFilter;
  items: ActivityItem[];
  next_before: string | null;
  unread_count: number;
};
export type ActivityItem = {
  id: string;
  kind: ActivityKind;
  created_at: string;
  unread: boolean;
  workspace_id: string;
  space: { id: string; name: string; kind: 'chat' | 'announcement' };
  message: {
    kind: 'text' | 'voice' | 'image';
    excerpt: string | null;
    voice_duration_ms: number | null;
  };
  thread_message_id: string | null;
  actor: { id: string; name: string; is_coach: boolean; avatar_url: string | null };
};
export const ActivityReadSchema = z.unknown();
export type ActivityRead = { read_at: string; unread_count: number };

export function excerptOf(_kind: string, _body: string | null): string | null {
  throw new Error('COMMUNITY-ACTIVITY-BE: not built yet');
}

export function activityCursor(_row: { us: string; id: string }): string {
  throw new Error('COMMUNITY-ACTIVITY-BE: not built yet');
}

export function parseActivityCursor(
  _before: string | undefined,
): { us: string; id: string } | null {
  throw new Error('COMMUNITY-ACTIVITY-BE: not built yet');
}
