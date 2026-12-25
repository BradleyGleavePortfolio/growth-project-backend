// Throwaway, never merged: the same jest without the type check, so that a break is judged by behaviour only.
module.exports = { ...require('./jest.config.js'), transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] } };
