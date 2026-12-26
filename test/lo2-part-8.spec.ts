jest.mock('../src/ai/ai-crisis-router', () => jest.requireActual('./lo2-parts').load(8));
import './crisis-numbers.spec';
