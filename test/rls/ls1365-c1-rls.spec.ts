jest.mock('../../src/connect/fees/transfer-orchestrator.service', () => jest.requireActual('../../src/connect/fees/ls-c1'));
process.env.MWB3_TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? '').replace(/connection_limit=\d+/, 'connection_limit=10');
jest.setTimeout(60_000);
// C1 the operation is looked up before the row is read
require('../refund-reversal-concurrency.live.spec');
