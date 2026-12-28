process.env.COMMUNITY_TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? '').split('?')[0];
export {};
