process.env.FEATURE_DUNNING_V2 = 'true';
jest.mock('./utils/recipe-library-db', () => {
  const real = jest.requireActual('./utils/recipe-library-db');
  const services = real.RecipeLibraryDb.prototype.services;
  real.RecipeLibraryDb.prototype.services = function () {
    const s = services.call(this);
    delete s.meals.prisma.dunningState;
    return s;
  };
  return real;
});
describe('DOUBLE without its line, switch on', () => { require('./recipe-library.spec'); });
export {};
