import type { Meta, StoryObj } from '@storybook/react-vite';
import { withReportPanel } from './ReportStoryDecorator';
import { ReportActions } from './ReportActions';
import { everydayReports } from './ReportInbox.fixtures';

const meta = {
  title: 'Design foundation/Report actions',
  component: ReportActions,
  decorators: [withReportPanel],
  parameters: { a11y: { test: 'error' } },
  args: {
    report: everydayReports[0],
    state: { kind: 'ready' },
    onAction: () => {},
    onNext: () => {},
    hasNext: true,
  },
} satisfies Meta<typeof ReportActions>;
export default meta;
type Story = StoryObj<typeof meta>;
export const AvailableActions: Story = {};
