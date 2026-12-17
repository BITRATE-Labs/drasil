export function reviewedKickMetadata(attention: string) {
  return {
    observed_action: 'kick',
    automatic_response_resolved_by: '123456789012345678',
    automatic_response_resolved_at: '2026-11-12T00:00:00.000Z',
    automatic_moderation_response: {
      action: 'kick',
      outcome: 'unknown',
      attention,
      caseId: null,
      updatedAt: '2026-11-11T00:00:00.000Z',
      failures: [{ step: 'kick', code: 'kick_outcome_unknown' }],
    },
  };
}
