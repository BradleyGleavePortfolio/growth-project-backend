import { ModulesContainer } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma.service';

/**
 * Every PrismaService instance is a PrismaClient with a connection pool of its own, so a feature
 * module that lists PrismaService as a provider opens one more pool (docs/database-pool.md). The
 * whole app shares the one of the global PrismaModule.
 */
describe('one database pool', () => {
  let moduleRef: TestingModule;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  }, 60_000);

  afterAll(() => moduleRef?.close());

  it('only PrismaModule provides PrismaService', () => {
    const owners = [...moduleRef.get(ModulesContainer).values()]
      .filter((m) => m.providers.has(PrismaService))
      .map((m) => m.metatype.name)
      .sort();
    expect(owners).toEqual(['PrismaModule']);
  });
});
