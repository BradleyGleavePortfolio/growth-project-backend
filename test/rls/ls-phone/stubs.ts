// @ts-nocheck
import { rowOf } from '../../../src/workout/same-exercise';
export const NOTE_MAX = 500;
export const exerciseById = (id: string) => rowOf(id, undefined) ?? undefined;
export const atStart = (s: string) => s;
export const YOUR_COACH = 'your coach';
