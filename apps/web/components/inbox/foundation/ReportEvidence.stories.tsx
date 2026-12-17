import type { Meta, StoryObj } from '@storybook/react-vite';
import { withReportPanel } from './ReportStoryDecorator';
import { ReportEvidence } from './ReportEvidence';
import { everydayReports } from './ReportInbox.fixtures';

const meta = {
  title: 'Design foundation/Report evidence',
  component: ReportEvidence,
  decorators: [withReportPanel],
  parameters: { a11y: { test: 'error' } },
  args: { items: everydayReports[0].evidence },
} satisfies Meta<typeof ReportEvidence>;
export default meta;
type Story = StoryObj<typeof meta>;
export const SubmittedEvidence: Story = {};
