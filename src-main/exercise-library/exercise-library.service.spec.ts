/**
 * Unit tests for ExerciseLibraryService: one exercise by an outside id.
 * The HTTP client (fetch) is mocked via jest.spyOn so no real network calls
 * are made.  Everything else is in test/exercise-own-list.spec.ts.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import { ExerciseLibraryService } from './exercise-library.service';
import type { Exercise } from './exercise.entity';

const MOCK_EXERCISE: Exercise = {
  id: '0001',
  name: 'barbell bench press',
  bodyPart: 'chest',
  equipment: 'barbell',
  target: 'pectorals',
  secondaryMuscles: ['triceps', 'deltoids'],
  instructions: ['Lie on bench', 'Lower bar to chest', 'Press up'],
  gifUrl: 'https://cdn.exercisedb.io/0001.gif',
};

function mockFetch(data: unknown, status = 200) {
  return jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  } as Response);
}

describe('ExerciseLibraryService', () => {
  let service: ExerciseLibraryService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExerciseLibraryService,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => {
              if (key === 'EXERCISEDB_API_KEY') return 'test-key';
              if (key === 'EXERCISEDB_API_HOST') return undefined; // use default
              return undefined;
            },
          },
        },
      ],
    }).compile();

    service = module.get<ExerciseLibraryService>(ExerciseLibraryService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getExerciseById', () => {
    it('returns the exercise when found', async () => {
      mockFetch(MOCK_EXERCISE);
      const exercise = await service.getExerciseById('0001');
      expect(exercise.id).toBe('0001');
      expect(exercise.name).toBe('barbell bench press');
    });

    it('throws NotFoundException when API returns empty object', async () => {
      mockFetch({});
      await expect(service.getExerciseById('9999')).rejects.toThrow(NotFoundException);
    });

    it('throws when API returns a non-200 status', async () => {
      mockFetch({ message: 'Not Found' }, 404);
      await expect(service.getExerciseById('0404')).rejects.toThrow();
    });
  });
});
