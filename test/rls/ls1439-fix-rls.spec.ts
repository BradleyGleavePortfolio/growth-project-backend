jest.mock('../../src/wearables/ingestion/ingestion.service', () =>
  jest.requireActual('../../src/wearables/ingestion/ls-fix'),
);
import './ls-1439-r1-rls.spec';
import './weights-replace-rls.spec';
import '../wearables/weights-replace.spec';
