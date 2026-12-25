import { readServerHealth } from './api';

vi.mock('axios', () => ({
  default: {
    create: () => ({
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      interceptors: {
        request: { use: vi.fn() },
        response: { use: vi.fn() }
      }
    })
  }
}));

test('accepts the server health payload without a success envelope', () => {
  expect(readServerHealth({
    status: 'healthy',
    timestamp: '2026-09-30T00:00:00.000Z',
    version: '1.2.0'
  })).toEqual({
    status: 'healthy',
    timestamp: '2026-09-30T00:00:00.000Z',
    version: '1.2.0'
  });
});

test('accepts a wrapped health payload', () => {
  expect(readServerHealth({
    success: true,
    data: { status: 'ok', timestamp: 't', version: '1.2.0' }
  })).toEqual({
    status: 'ok',
    timestamp: 't',
    version: '1.2.0'
  });
});

test('rejects a payload that is not healthy', () => {
  expect(() => readServerHealth({ error: 'down' })).toThrow('down');
  expect(() => readServerHealth(undefined)).toThrow('Health check failed');
});
