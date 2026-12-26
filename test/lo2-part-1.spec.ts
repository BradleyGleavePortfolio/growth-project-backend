jest.mock('../src/ai/ai-crisis-router', () => jest.requireActual('./lo2-parts').load(1));
import './crisis-numbers.spec';
