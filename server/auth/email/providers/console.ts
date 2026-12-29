import { EmailProvider, SendEmailParams } from '../types.js';

function redactSensitiveEmailContent(text: string): string {
  return text
    .replace(/([?&]token=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/[^\s"'<>]+token=)[^\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/\b[0-9a-f]{48,}\b/gi, '[REDACTED_TOKEN]');
}

function maskEmailAddress(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '[REDACTED_EMAIL]';
  const safeLocal = local.length <= 2 ? `${local[0] || '*'}*` : `${local.slice(0, 2)}***`;
  return `${safeLocal}@${domain}`;
}

export class ConsoleEmailProvider implements EmailProvider {
  name = 'console';

  async send(params: SendEmailParams): Promise<void> {
    const allowUnsafe = process.env.NODE_ENV !== 'production' && process.env.ALLOW_UNSAFE_EMAIL_LOG === '1';
    console.log('\n================== [TAXSHIELD EMAIL - NOT SENT / CONSOLE DEV] ==================');
    console.log(`To:      ${allowUnsafe ? params.to : maskEmailAddress(params.to)}`);
    console.log(`Subject: ${params.subject}`);
    console.log('--------------------------------------------------------------------------------');
    console.log(allowUnsafe ? params.textBody : redactSensitiveEmailContent(params.textBody));
    if (!allowUnsafe) {
      console.log('[Note: tokens/links redacted by default. Set ALLOW_UNSAFE_EMAIL_LOG=1 in local dev only to print full links.]');
    }
    console.log('================================================================================\n');
  }
}
