import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import ConfigureTab from './ConfigureTab';
import { bucketService } from '../services/api';

jest.mock('../services/api', () => ({
  bucketService: {}
}));

beforeEach(() => {
  bucketService.checkHealth = () => Promise.resolve({ installed: true, version: 'test' });
});

test('the alias name pattern is valid in browsers and refuses other characters', () => {
  render(<ConfigureTab />);
  fireEvent.click(screen.getByRole('button', { name: 'Add S3 Connection' }));

  const { pattern } = screen.getByPlaceholderText('e.g., source-s3, dest-minio') as HTMLInputElement;
  // Browsers compile the attribute with the v flag and ignore it when that fails. jsdom uses the u flag.
  const expression = new RegExp(`^(?:${pattern})$`, 'v');

  expect(expression.test('source-s3_1')).toBe(true);
  expect(expression.test('bad name!')).toBe(false);
});
