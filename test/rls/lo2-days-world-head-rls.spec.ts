// @ts-nocheck
// The same with the zone lookup as it stands at the head of #1430, without #1440.
jest.mock('../../src/notifications/recipient-timezone', () => jest.requireActual('./lo2-head-zone'));
import './lo2-days-world-rls.spec';
