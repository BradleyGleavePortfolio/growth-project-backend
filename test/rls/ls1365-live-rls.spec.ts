process.env.MWB3_TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
// the live spec with the failing test
require('../money-webhook-regrant.live.spec');
