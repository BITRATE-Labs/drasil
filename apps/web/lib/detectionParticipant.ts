// SQL for a detection_events row aliased as de. Share these predicates so an
// opening and a participant profile agree on who acted in this server.
export const directReportSql = `(
  de.detection_type = 'user_report' and de.metadata->>'reportIntakeId' is null
  and (de.metadata->>'type' = 'user_report'
    or (de.metadata->>'type' = 'message_report'
        and de.metadata->>'sourceGuildId' = de.server_id
        and de.metadata->>'targetUserId' = de.user_id))
)`;

export const bulkIntakeSql = `(de.detection_type = 'role_intake' and de.metadata->>'type' = 'admin_role_intake')`;

// In a manual role assignment adminId can name the bot. Only the recorded
// assigner is a participant. A bulk intake has an initiating moderator instead.
export const detectionParticipantSql = `case
  when de.detection_type = 'admin_case' or ${bulkIntakeSql} then de.metadata->>'adminId'
  when de.detection_type = 'role_intake' then de.metadata->>'assignedById'
  when ${directReportSql} then de.metadata->>'reporterId'
end`;
