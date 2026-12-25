import React from 'react';
import { render, screen } from '@testing-library/react';
import App from './App';

vi.mock('axios', () => ({
  default: {
    create: () => ({
      get: vi.fn(() => Promise.reject(new Error('offline'))),
      post: vi.fn(() => Promise.reject(new Error('offline'))),
      put: vi.fn(() => Promise.reject(new Error('offline'))),
      interceptors: {
        request: { use: vi.fn() },
        response: { use: vi.fn() }
      }
    })
  }
}));

test('renders the migration dashboard', async () => {
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'S3 Migration Dashboard' })).toBeInTheDocument();
});
