/**
 * CHAT-PHOTO-BE-2 (LO C1 of #1394): storage answers the read of a good photo with an error page. That is storage's
 * fault and not the photo's: 503, and the upload stays, for a space photo and a meal photo alike, whatever the status
 * of the page (the chat's case is in test/rls/chat-photos-rls.spec.ts). The real services and photo store run over a
 * fake storage client.
 */
import { HttpException, Logger } from '@nestjs/common';
import type { User } from '@prisma/client';
import {
  CommunityImageStore,
  mintImageKey,
  mintMealImageKey,
} from '../../../src/community/images/community-image-store';
import { CommunityMessagesService } from '../../../src/community/messages/community-messages.service';
import { MealPhotoService } from '../../../src/log/meal-photo.service';
import { cast } from '../../engagement/_fake-db';
import { textPasses } from '../safety/safety-test-helpers';
import { JFIF, jpeg } from './jpeg-fixtures';

const ME = 'aaaaaaaa-0000-4000-8000-000000000001';
const SPACE = '11111111-1111-4111-8111-111111111111';
const photo = jpeg(JFIF);
const remove = jest.fn(async (_keys: string[]) => ({ data: [], error: null }));
const bucket = {
  info: async () => ({ data: { size: photo.length, contentType: 'image/jpeg' }, error: null }),
  createSignedUrl: async () => ({ data: { signedUrl: 'https://s.test/sign' }, error: null }),
  remove,
};
const store = new CommunityImageStore(
  cast({ getClient: () => ({ storage: { from: () => bucket } }) }),
);

const inSpace = () => {
  const cohort = { id: SPACE, workspace_id: 'w', kind: 'group' };
  const access = {
    findCohort: async () => cohort,
    canAccessCohort: async () => true,
    assertCanPost: async () => undefined,
  };
  const service = new CommunityMessagesService(
    cast(access),
    cast({}),
    cast({}),
    cast({}),
    cast(textPasses),
    cast({}),
    store,
  );
  const image = { key: mintImageKey(ME, SPACE), width: 1, height: 1 };
  return service.send(cast<User>({ id: ME }), SPACE, '', undefined, undefined, image);
};
const onMeal = () => {
  const none = { findUnique: async () => null, findFirst: async () => null };
  const own = { findUnique: async () => ({ user_id: ME }) };
  const db = { loggedFoodEntry: own, foodEntryPhoto: none, communityVoiceErasure: none };
  const photoOf = { key: mintMealImageKey(ME), width: 1, height: 1 };
  return new MealPhotoService(cast(db), store).attach(ME, 'entry', photoOf);
};

beforeEach(() => {
  remove.mockClear();
  process.env.FEATURE_COMMUNITY_IMAGES = 'true';
  process.env.VOICE_KEY_SIGNING_SECRET = 'made-up-secret-for-photo-tests';
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  delete process.env.FEATURE_COMMUNITY_IMAGES;
  delete process.env.VOICE_KEY_SIGNING_SECRET;
  jest.restoreAllMocks();
});

it.each(
  [400, 429, 503].flatMap((status) => [
    { name: 'a space photo', status, send: inSpace, code: 'community.image.storage_unavailable' },
    { name: 'a meal photo', status, send: onMeal, code: 'log.photo.storage_unavailable' },
  ]),
)(
  '$name, and storage answers with an error page of $status: 503, the upload stays',
  async ({ status, send, code }) => {
    const page = new Response(`{"statusCode":"${status}","error":"Slow down"}`, { status });
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(page);
    const refusal = await send().catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(HttpException);
    expect(cast<HttpException>(refusal).getStatus()).toBe(503);
    expect(cast<HttpException>(refusal).getResponse()).toMatchObject({ code });
    expect(remove).not.toHaveBeenCalled();
  },
);
