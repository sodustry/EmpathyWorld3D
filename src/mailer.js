import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';

/**
 * メール送信。
 * - SMTP_HOST が設定されていれば SMTP で送信する。
 * - 未設定（開発時）は data/mail-outbox/ に .eml を保存し、本文をコンソールに表示する。
 * - テストでは config.mailTransport に { send(message) } を渡して差し替える。
 */
export function createMailer(config) {
  if (config.mailTransport) return config.mailTransport;

  if (config.smtp.host) {
    const transport = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    });
    return {
      async send(message) {
        await transport.sendMail({ from: config.mailFrom, ...message });
      },
    };
  }

  const outbox = path.join(config.dataDir, 'mail-outbox');
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  return {
    async send(message) {
      const info = await transport.sendMail({ from: config.mailFrom, ...message });
      fs.mkdirSync(outbox, { recursive: true });
      const file = path.join(outbox, `${new Date().toISOString().replace(/[:.]/g, '-')}.eml`);
      fs.writeFileSync(file, info.message);
      console.log(`[開発用メール] 宛先: ${message.to} / 件名: ${message.subject}\n${message.text}\n（保存先: ${file}）`);
    },
  };
}

function footer(config) {
  return `\n\n--\n${config.siteName}\n${config.baseUrl}\nこのメールに心当たりがない場合は、破棄してください。お問い合わせ: ${config.contactEmail}`;
}

export function verificationMail(config, { to, name, url }) {
  return {
    to,
    subject: `【${config.siteName}】メールアドレスの確認`,
    text: `${name} さん\n\n${config.siteName} へのご登録ありがとうございます。\n次のリンクを開いて、メールアドレスの確認を完了してください。確認が済むとモデルを投稿できるようになります。\n\n${url}\n\nこのリンクの有効期限は24時間です。${footer(config)}`,
  };
}

export function passwordResetMail(config, { to, name, url }) {
  return {
    to,
    subject: `【${config.siteName}】パスワードの再設定`,
    text: `${name} さん\n\nパスワード再設定のご依頼を受け付けました。\n次のリンクを開いて、新しいパスワードを設定してください。\n\n${url}\n\nこのリンクの有効期限は1時間で、1回だけ使えます。\nご依頼に心当たりがない場合は、このメールを破棄してください。パスワードは変更されません。${footer(config)}`,
  };
}

export function emailChangeConfirmMail(config, { to, name, url }) {
  return {
    to,
    subject: `【${config.siteName}】メールアドレス変更の確認`,
    text: `${name} さん\n\n${config.siteName} のアカウントのメールアドレスを、このアドレス（${to}）に変更する手続きを受け付けました。\n次のリンクを開くと変更が完了します。\n\n${url}\n\nこのリンクの有効期限は24時間です。開くまでは、これまでのメールアドレスでログインできます。${footer(config)}`,
  };
}

export function emailChangeRequestedMail(config, { to, name, newEmail }) {
  return {
    to,
    subject: `【${config.siteName}】メールアドレス変更の手続きがありました`,
    text: `${name} さん\n\nあなたのアカウントのメールアドレスを ${maskEmail(newEmail)} に変更する手続きがありました。\n新しいアドレスに届いたリンクが開かれると、変更が完了します。\n\n心当たりがない場合は、すぐにログインしてパスワードを変更し、「アカウント設定」から手続きを取り消してください。${footer(config)}`,
  };
}

export function emailChangedMail(config, { to, name, newEmail }) {
  return {
    to,
    subject: `【${config.siteName}】メールアドレスが変更されました`,
    text: `${name} さん\n\nあなたのアカウントのメールアドレスが ${maskEmail(newEmail)} に変更されました。今後のログインには新しいアドレスを使ってください。\n\n心当たりがない場合は、すぐにお問い合わせください。${footer(config)}`,
  };
}

/** 運営者向け: 新しい通報の知らせ。通報者の連絡先などの個人情報はメールに載せない。 */
export function reportNotificationMail(config, { to, report, reasonName, model, reporterName, urgent }) {
  const details = report.details ? report.details.slice(0, 500) + (report.details.length > 500 ? '…' : '') : '（なし）';
  return {
    to,
    subject: `【${config.siteName}】${urgent ? '【至急】' : ''}新しい通報: ${model.title}`,
    text: [
      '運営者の皆さま',
      '',
      '新しい通報が届きました。運営画面で内容を確認し、対応してください。',
      '',
      `対象モデル: ${model.title}（#${model.id}）`,
      `投稿者: ${model.author_name}`,
      `理由: ${reasonName}`,
      `通報者: ${reporterName}${report.contact ? '（連絡先の入力あり。運営画面で確認できます）' : ''}`,
      '補足:',
      details,
      '',
      `通報を確認する: ${config.baseUrl}/admin/reports/${report.id}`,
      `モデルを見る: ${config.baseUrl}/models/${model.id}`,
      '',
      '同じモデルへの通報が1時間以内に続いた場合、2件目以降の通知は省略します。',
      'このメールの受け取りは「アカウント設定」で止められます。',
    ].join('\n'),
  };
}

export function retentionWarningMail(config, { to, name, deadline, models }) {
  return {
    to,
    subject: `【${config.siteName}】あと7日で投稿したモデルが削除されます`,
    text: `${name} さん

${config.siteName} では、1か月に1回以上ログイン（またはログインした状態でサイトを利用）していただくことで、投稿したモデルの保存を更新しています。

あなたのアカウントは ${deadline} までに更新がないと、投稿したモデル ${models} 件が削除されます（アカウントは残ります）。

残す場合は、期限までに次のページからログインしてください。
${config.baseUrl}/login${footer(config)}`,
  };
}

/** 運営者向け: 監視の通知（エラー・空き容量・エラー率など）。 */
export function alertMail(config, { to, subject, lines }) {
  return {
    to,
    subject: `【${config.siteName}】【監視】${subject}`,
    text: ['運営者の皆さま', '', ...lines, '', `運営画面: ${config.baseUrl}/admin/status`].join('\n'),
  };
}

/** 運営者向け: 定期バックアップの失敗。 */
export function backupFailedMail(config, { to, message, at }) {
  return {
    to,
    subject: `【${config.siteName}】【至急】バックアップに失敗しました`,
    text: [
      '運営者の皆さま',
      '',
      '定期バックアップに失敗しました。原因を確認し、必要なら手動でバックアップを取ってください。',
      '',
      `日時: ${at}`,
      `内容: ${message}`,
      '',
      `運営画面: ${config.baseUrl}/admin`,
      '手動で実行する: npm run backup（Docker の場合: docker compose exec -u node backup node scripts/backup.js）',
    ].join('\n'),
  };
}

/** 古いアドレス宛ての通知では、新しいアドレスを一部伏せて表示する。 */
export function maskEmail(email) {
  const [local, domain = ''] = String(email).split('@');
  const shown = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${shown}${'*'.repeat(Math.max(3, local.length - shown.length))}@${domain}`;
}

export function twoFactorChangedMail(config, { to, name, enabled, byAdmin = false }) {
  const what = enabled ? '有効にしました' : byAdmin ? '運営により解除されました' : '無効にしました';
  return {
    to,
    subject: `【${config.siteName}】2段階認証を${enabled ? '有効にしました' : '解除しました'}`,
    text: `${name} さん\n\nあなたのアカウントの2段階認証を${what}。\n心当たりがない場合は、すぐにパスワードを変更し、お問い合わせください。${footer(config)}`,
  };
}

export function passwordChangedMail(config, { to, name }) {
  return {
    to,
    subject: `【${config.siteName}】パスワードが変更されました`,
    text: `${name} さん\n\nあなたのアカウントのパスワードが変更されました。\n心当たりがない場合は、すぐに「パスワードを忘れた方」から再設定し、お問い合わせください。${footer(config)}`,
  };
}
