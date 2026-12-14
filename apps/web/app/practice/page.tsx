import { notFound } from 'next/navigation';
import { PracticeQueue } from '@/components/practice/PracticeQueue';

export default function PracticePage() {
  if (process.env.NODE_ENV !== 'development' || process.env.DRASIL_SANDBOX !== 'true') notFound();
  return <PracticeQueue />;
}
