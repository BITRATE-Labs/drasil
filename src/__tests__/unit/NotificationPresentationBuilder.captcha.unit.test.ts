import { EmbedBuilder } from 'discord.js';
import { NotificationPresentationBuilder } from '../../services/NotificationPresentationBuilder';
import {
  CaptchaChallengePassEffect,
  CaptchaChallengeRequestOutcome,
  CaptchaChallengeRequestSource,
  CaptchaChallengeStatus,
  CaptchaProvider,
} from '../../repositories/types';
import {
  buildCaptchaChallenge,
  getField,
  setupNotificationPresentation,
} from './notificationPresentationBuilderTestHarness';

describe('NotificationPresentationBuilder (unit)', () => {
  const { builder } = setupNotificationPresentation();

  it('attributes the check to the trap-role rule separately from join checks', () => {
    const embed = new EmbedBuilder();
    builder.upsertCaptchaChallengePresentation(embed, {
      ...buildCaptchaChallenge(),
      request_source: CaptchaChallengeRequestSource.AUTOMATIC_TRAP_ROLE,
      requested_by: null,
    });
    expect(getField(embed, NotificationPresentationBuilder.CAPTCHA_FIELD_NAME)).toContain(
      'Drasil trap-role rule'
    );
  });

  it('retains the selected native method in case diagnostics without answer material', () => {
    const embed = new EmbedBuilder();
    builder.upsertCaptchaChallengePresentation(
      embed,
      buildCaptchaChallenge({ provider: CaptchaProvider.DISCORD_IMAGE })
    );
    const value = getField(embed, NotificationPresentationBuilder.CAPTCHA_FIELD_NAME);
    expect(value).toContain('Method: Discord image CAPTCHA');
    expect(value).not.toContain('Link delivery');
    expect(value).not.toContain('digest');
  });

  it('replaces the typed browser security-check field as the challenge advances', () => {
    const embed = new EmbedBuilder().setTitle('Suspicious User');
    builder.upsertCaptchaChallengePresentation(
      embed,
      buildCaptchaChallenge({
        generation: 2,
        submission_count: 1,
        delivery_error_code: 'discord_delivery_failed',
      })
    );

    expect(getField(embed, NotificationPresentationBuilder.CAPTCHA_FIELD_NAME)).toContain(
      'Status: Pending'
    );
    expect(getField(embed, NotificationPresentationBuilder.CAPTCHA_FIELD_NAME)).toContain(
      'Generation: 2 · Submissions: 1'
    );
    expect(getField(embed, NotificationPresentationBuilder.CAPTCHA_FIELD_NAME)).toContain(
      'Link delivery: failed (discord delivery failed)'
    );

    builder.upsertCaptchaChallengePresentation(
      embed,
      buildCaptchaChallenge({
        generation: 2,
        status: CaptchaChallengeStatus.BYPASSED,
        bypassed_at: new Date('2026-01-03T01:00:00Z'),
        bypassed_by: 'moderator-2',
        bypass_reason: 'Identity confirmed another way',
      })
    );

    const captchaFields = (embed.data.fields ?? []).filter(
      (field) => field.name === NotificationPresentationBuilder.CAPTCHA_FIELD_NAME
    );
    expect(captchaFields).toHaveLength(1);
    expect(captchaFields[0].value).toContain('Status: Bypassed by moderator');
    expect(captchaFields[0].value).toContain('by <@moderator-2>');
    expect(captchaFields[0].value).toContain('Bypass reason: Identity confirmed another way');
    expect(captchaFields[0].value).not.toContain('Expires:');
  });

  it('shows bounded prior CAPTCHA generations in the admin notification', () => {
    const embed = new EmbedBuilder().setTitle('Suspicious User');
    builder.upsertCaptchaChallengePresentation(
      embed,
      buildCaptchaChallenge({
        generation: 3,
        history: [
          {
            generation: 1,
            provider: CaptchaProvider.TURNSTILE,
            method_revision: 0,
            request_source: CaptchaChallengeRequestSource.MODERATOR,
            pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
            case_revision_at_issue: 0,
            requested_by: 'moderator-1',
            requested_at: new Date('2026-01-01T00:00:00Z'),
            presented_at: null,
            outcome: null,
            outcome_at: null,
            delivery_error_code: 'discord_delivery_failed',
            bypassed_by: null,
            bypassed_at: null,
            bypass_reason: null,
          },
          {
            generation: 2,
            provider: CaptchaProvider.TURNSTILE,
            method_revision: 0,
            request_source: CaptchaChallengeRequestSource.MODERATOR,
            pass_effect: CaptchaChallengePassEffect.EVIDENCE_ONLY,
            case_revision_at_issue: 0,
            requested_by: 'moderator-2',
            requested_at: new Date('2026-01-02T00:00:00Z'),
            presented_at: new Date('2026-01-02T00:01:00Z'),
            outcome: CaptchaChallengeRequestOutcome.BYPASSED,
            outcome_at: new Date('2026-01-02T00:02:00Z'),
            delivery_error_code: null,
            bypassed_by: 'moderator-2',
            bypassed_at: new Date('2026-01-02T00:02:00Z'),
            bypass_reason: 'Identity confirmed',
          },
        ],
      })
    );

    const field = getField(embed, NotificationPresentationBuilder.CAPTCHA_FIELD_NAME);
    expect(field).toContain('Previous generations:');
    expect(field).toContain(
      '• 1: Cloudflare Turnstile, no outcome recorded, delivery failed (discord delivery failed)'
    );
    expect(field).toContain(
      '• 2: Cloudflare Turnstile, bypassed, no delivery failure recorded, bypass: Identity confirmed'
    );
  });
});
