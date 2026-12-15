import { notFound } from 'next/navigation';
import { practiceAvailable } from '@/lib/practiceAvailable';
import { PracticeQueue } from '@/components/practice/PracticeQueue';

export default function PracticePage() {
  if (!practiceAvailable()) notFound();
  return <PracticeQueue />;
}
