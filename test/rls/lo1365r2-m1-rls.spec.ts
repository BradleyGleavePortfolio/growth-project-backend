// Scratch for the lane only.
jest.mock('../../src/checkout/dispute-won-alert.service', () => jest.requireActual('../../src/checkout/dispute-won-alert-m1.service'));
require('../dispute-won-alert.spec');
