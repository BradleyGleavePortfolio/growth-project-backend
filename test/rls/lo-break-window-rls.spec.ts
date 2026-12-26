// LO lens, round 1, never merged: the suites of the change with one condition of the delete taken out (window).
jest.mock('../../src/wearables/ingestion/ingestion.service', () =>
  jest.requireActual('../../src/wearables/ingestion/lo-mut-window.service'),
);
import '../wearables/weights-replace.spec';
import './weights-replace-rls.spec';
