import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ThemeToggle } from './ThemeToggle';

it('waits for the current theme before promising a switch or accepting input', () => {
  const html = renderToStaticMarkup(<ThemeToggle />);
  expect(html).toContain('Toggle light and dark mode');
  expect(html).toContain('disabled=""');
  expect(html).not.toContain('Switch to');
});
