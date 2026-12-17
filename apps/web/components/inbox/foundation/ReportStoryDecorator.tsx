import type { Decorator } from '@storybook/react-vite';
import { Foundation } from '@/components/workspace/Foundation';

export const withReportPanel: Decorator = (Story) => (
  <Foundation theme="dark">
    <div style={{ maxWidth: 800, padding: 28 }}>
      <Story />
    </div>
  </Foundation>
);
