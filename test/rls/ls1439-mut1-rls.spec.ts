jest.mock('../../src/wearables/ingestion/ingestion.service', () =>
  jest.requireActual('../../src/wearables/ingestion/ls-mut1'),
);
import './weights-replace-rls.spec';
import '../wearables/weights-replace.spec';
