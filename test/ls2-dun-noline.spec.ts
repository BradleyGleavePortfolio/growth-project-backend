process.env.FEATURE_DUNNING_V2 = 'true';
jest.mock('./utils/recipe-library-db', () => jest.requireActual('./utils/ls2-noline-db'));
describe('SWITCH ON, double noline', () => { require('./recipe-library.spec'); require('./prep-guide-suggestions.spec'); });
export {};
