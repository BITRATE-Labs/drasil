import type { ComponentProps } from 'react';
import { StaffReviewAction } from './StaffReviewAction';
import styles from './StaffReview.module.css';

export function StaffReviewNotice(props: ComponentProps<typeof StaffReviewAction>) {
  return (
    <section aria-label="Staff review for this case" className={styles.notice}>
      <div>
        <strong>Closed automatically, marked for staff review</strong>
        <p>
          Member access is unchanged. Marking it reviewed does not reopen the case or restrict the
          member.
        </p>
      </div>
      <StaffReviewAction {...props} />
    </section>
  );
}
