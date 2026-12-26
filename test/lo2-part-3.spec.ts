jest.mock('../src/ai/ai-crisis-router', () => jest.requireActual('./lo2-parts').load(3));
import './crisis-numbers.spec';
