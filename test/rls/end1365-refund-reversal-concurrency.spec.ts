// SCRATCH, never merged: runs the live spec of the default lane on this lane's own Postgres.
const own = new URL(process.env.TEST_DATABASE_URL || '');
own.search = '';
process.env.MWB3_TEST_DATABASE_URL = own.toString();
process.env.DATABASE_URL = own.toString();
process.env.DIRECT_URL = own.toString();
jest.setTimeout(120_000);
require('../refund-reversal-concurrency.live.spec');
export {};
