jest.mock('../src/invite-codes/invite-codes.service', () => jest.requireActual('../src/invite-codes/invite-codes.service.ls-s7'));
require('./code-packages-pick-be.spec');
export {};
