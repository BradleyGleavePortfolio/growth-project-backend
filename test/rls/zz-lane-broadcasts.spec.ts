process.env.COMMUNITY_TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
require('../broadcasts/broadcasts-dispatch.live.spec');
